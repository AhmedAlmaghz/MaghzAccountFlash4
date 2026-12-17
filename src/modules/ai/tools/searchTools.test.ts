import { describe, it, expect, vi, beforeEach } from 'vitest';
import { searchTools } from './searchTools';
import type { ToolContext } from '../types';
import type { User } from '@/modules/auth/types';
import { useAuthStore } from '@/modules/auth/store';

vi.mock('@/modules/sales/api', () => ({
  salesApi: {
    getCustomersPaginated: vi.fn(),
    getQuotations: vi.fn(),
    getQuotationsPaginated: vi.fn(),
    getInvoices: vi.fn(),
    getInvoicesPaginated: vi.fn(),
    getReturns: vi.fn(),
    getReturnsPaginated: vi.fn(),
  },
}));

vi.mock('@/modules/purchases/api', () => ({
  purchasesApi: {
    getSuppliersPaginated: vi.fn(),
    getInvoices: vi.fn(),
    getOrders: vi.fn(),
    getOrdersPaginated: vi.fn(),
    getReturns: vi.fn(),
    getReturnsPaginated: vi.fn(),
  },
}));

vi.mock('@/modules/inventory/api', () => ({
  inventoryApi: {
    getProductsPaginated: vi.fn(),
    getWarehouses: vi.fn(),
    getInventoryTransactionsPaginated: vi.fn(),
    getStockAdjustments: vi.fn(),
    getStockAdjustmentsPaginated: vi.fn(),
    getStockTransfers: vi.fn(),
    getStockTransfersPaginated: vi.fn(),
  },
}));

vi.mock('@/modules/accounting/api', () => ({
  accountingApi: {
    getAccounts: vi.fn(),
    getReceiptVouchersPaginated: vi.fn(),
    getPaymentVouchersPaginated: vi.fn(),
    getTransactionsPaginated: vi.fn(),
    searchAccounts: vi.fn(),
  },
}));

vi.mock('@/modules/crm/api', () => ({
  crmApi: {
    getLeadsPaginated: vi.fn(),
    getOpportunitiesPaginated: vi.fn(),
    getTasksPaginated: vi.fn(),
    getActivitiesPaginated: vi.fn(),
  },
}));

vi.mock('@/modules/manufacturing/api', () => ({
  manufacturingApi: {
    getBoms: vi.fn(),
    getBomsPaginated: vi.fn(),
    getWorkOrders: vi.fn(),
    getWorkOrdersPaginated: vi.fn(),
  },
}));

vi.mock('@/modules/hr/api', () => ({
  hrApi: {
    getEmployeesPaginated: vi.fn(),
    getAttendance: vi.fn(),
    getAttendancePaginated: vi.fn(),
    getLeavesPaginated: vi.fn(),
    getEndOfServicesPaginated: vi.fn(),
    getPayrollRunsPaginated: vi.fn(),
  },
}));

vi.mock('@/core/api', () => ({
  getProductTypes: vi.fn().mockResolvedValue({ success: true, data: [] }),
}));

import { salesApi } from '@/modules/sales/api';
import { inventoryApi } from '@/modules/inventory/api';
import { purchasesApi } from '@/modules/purchases/api';
import { accountingApi } from '@/modules/accounting/api';
import { crmApi } from '@/modules/crm/api';
import { manufacturingApi } from '@/modules/manufacturing/api';
import { hrApi } from '@/modules/hr/api';
import type { Account } from '@/modules/accounting/types';

const ctx: ToolContext = { companyId: 'c1', userId: 'u1' };

const adminUser: User = { id: '1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };

function findTool(name: string) {
  const tool = searchTools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not found`);
  return tool;
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.getState().login(adminUser);
});

describe('AI search tools — fuzzy matching against DB rows', () => {
  describe('search.customers', () => {
    it('matches customers whose name contains query letters even when DB has ة but query has ه', async () => {
      // The DB stores "شركة الأمل" with ة, but the user typed "شركه الامل" with ه.
      // Old behavior: ILIKE %شركه الامل% did NOT match "شركة الأمل" → empty results.
      // New behavior: fuzzy matching in JS normalizes both sides → match found.
      // Phase-44: the parallel server pass is filter-aware — raw ILIKE
      // '%شركه الامل%' cannot match 'شركة الأمل' (ة/ه + أ/ا), so the
      // server returns nothing and only the fuzzy window finds c1.
      vi.mocked(salesApi.getCustomersPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? { success: true, data: { items: [], total: 0, page: 1, pageSize: 200, totalPages: 0 } }
        : {
            success: true,
            data: {
              items: [
                { id: 'c1', name: 'شركة الأمل للتجارة', phone: '777111222', balance: 5000, code: 'CUST-001' },
                { id: 'c2', name: 'مؤسسة النور', phone: '777333444', balance: 0, code: 'CUST-002' },
              ],
              total: 2,
              page: 1,
              pageSize: 200,
              totalPages: 1,
            },
          }) as never);

      const result = await findTool('search.customers').execute({ query: 'شركه الامل' }, ctx);

      expect(result).toMatchObject({
        matches: expect.arrayContaining([
          expect.objectContaining({ id: 'c1', name: 'شركة الأمل للتجارة' }),
        ]),
        totalMatches: 1,
      });
    });

    it('returns empty when nothing matches', async () => {
      vi.mocked(salesApi.getCustomersPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? { success: true, data: { items: [], total: 0, page: 1, pageSize: 200, totalPages: 0 } }
        : {
            success: true,
            data: {
              items: [
                { id: 'c1', name: 'شركة الأمل', phone: '777', balance: 0, code: 'C1' },
              ],
              total: 1, page: 1, pageSize: 200, totalPages: 1,
            },
          }) as never);

      const result = await findTool('search.customers').execute({ query: 'xyzabc' }, ctx);

      expect(result).toMatchObject({ matches: [], totalMatches: 0 });
    });
  });

  describe('search.products', () => {
    it('matches product with alef variants (أرز vs ارز)', async () => {
      // DB has "أرز بسمتي" but user typed "ارز بسمتي"
      // Server ILIKE '%ارز بسمتي%' misses 'أرز بسمتي' (أ/ا) — empty pass;
      // the fuzzy window is what finds p1 (and correctly excludes p2).
      vi.mocked(inventoryApi.getProductsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? { success: true, data: { items: [], total: 0, page: 1, pageSize: 200, totalPages: 0 } }
        : {
            success: true,
            data: {
              items: [
                { id: 'p1', code: 'PRD-001', nameAr: 'أرز بسمتي فاخر', nameEn: 'Basmati Rice', salePrice: 3200, costPrice: 2800, quantity: 100, barcode: '', sku: '' },
                { id: 'p2', code: 'PRD-015', nameAr: 'بسكويت أوريو', nameEn: 'Oreo Biscuit', salePrice: 650, costPrice: 550, quantity: 50, barcode: '', sku: '' },
              ],
              total: 2, page: 1, pageSize: 200, totalPages: 1,
            },
          }) as never);

      const result = await findTool('search.products').execute({ query: 'ارز بسمتي' }, ctx);

      expect(result).toMatchObject({
        matches: expect.arrayContaining([
          expect.objectContaining({ id: 'p1', code: 'PRD-001' }),
        ]),
      });
      // Should NOT match Oreo for "ارز"
      const matchIds = (result as { matches: { id: string }[] }).matches.map((m) => m.id);
      expect(matchIds).not.toContain('p2');
    });

    it('matches by SKU and barcode', async () => {
      vi.mocked(inventoryApi.getProductsPaginated).mockResolvedValue({
        success: true,
        data: {
          items: [
            { id: 'p1', code: 'PRD-001', nameAr: 'منتج ١', nameEn: '', salePrice: 100, costPrice: 80, quantity: 5, barcode: '6281234567890', sku: 'SKU-A1' },
          ],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      });

      const bySku = await findTool('search.products').execute({ query: 'SKU-A1' }, ctx);
      expect((bySku as { matches: { id: string }[] }).matches.map((m) => m.id)).toContain('p1');

      const byBarcode = await findTool('search.products').execute({ query: '6281234' }, ctx);
      expect((byBarcode as { matches: { id: string }[] }).matches.map((m) => m.id)).toContain('p1');
    });

    it('finds a multi-word partial that is NOT a contiguous substring (transcript regression)', async () => {
      // Real session 2026-09-10: "شوكلاتة صغير" never appears verbatim
      // ("شوكلاتة سويت مون صغير 65جم…") — whole-string fuzzy scored < 0.35
      // and the agent retried the same dead query 4 times. Token-aware
      // scoring finds it via the individual words.
      vi.mocked(inventoryApi.getProductsPaginated).mockResolvedValue({
        success: true,
        data: {
          items: [
            { id: 'p-small', code: 'PRD-0008', nameAr: 'شوكلاتة سويت مون صغير 65جم 1×24', nameEn: '', salePrice: 10800, costPrice: 10000, quantity: 4, barcode: '', sku: '' },
            { id: 'p-big', code: 'PRD-0009', nameAr: 'شوكلاتة سويت مون كبير 125جم 1×12', nameEn: '', salePrice: 10800, costPrice: 10000, quantity: 4, barcode: '', sku: '' },
          ],
          total: 2, page: 1, pageSize: 200, totalPages: 1,
        },
      });

      const result = await findTool('search.products').execute({ query: 'شوكلاتة صغير' }, ctx);
      const ids = (result as { matches: { id: string }[] }).matches.map((m) => m.id);
      expect(ids).toContain('p-small');
      // Exact-phrase product ranks first
      expect(ids[0]).toBe('p-small');
    });
  });

  describe('search.suppliers', () => {
    it('matches suppliers with yeh variants (ى vs ي)', async () => {
      vi.mocked(purchasesApi.getSuppliersPaginated).mockResolvedValue({
        success: true,
        data: {
          items: [
            { id: 's1', name: 'مورّد الأوائل', phone: '711', balance: 0, code: 'SUP-001' },
          ],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      });

      const result = await findTool('search.suppliers').execute({ query: 'مورد الاول' }, ctx);

      expect((result as { matches: { id: string }[] }).matches.map((m) => m.id)).toContain('s1');
    });
  });

  describe('search.accounts', () => {
    const makeAccount = (over: Partial<Account> & Pick<Account, 'id' | 'code' | 'nameAr'>): Account => ({
      companyId: 'c1',
      type: 'expense',
      nature: 'debit',
      isGroup: false,
      balance: 0,
      isActive: true,
      ...over,
    });

    it('finds an expense account from a multi-word request that is NOT a substring of the name', async () => {
      // Regression (chat transcript): user asked "سند صرف سداد اشتراك الانترنت".
      // Old behavior: substring filter `name.includes("اشتراك انترنت")` failed
      // against "مصروفات الإنترنت والاتصالات" → "لا توجد نتائج".
      vi.mocked(accountingApi.searchAccounts).mockResolvedValue({
        success: true,
        data: [
          makeAccount({ id: 'a1', code: '51103', nameAr: 'مصروفات الإنترنت والاتصالات' }),
          makeAccount({ id: 'a2', code: '51101', nameAr: 'رواتب وأجور', type: 'expense' }),
        ],
      });

      const result = await findTool('search.accounts').execute({ query: 'اشتراك الانترنت' }, ctx);

      expect((result as { matches: { id: string }[] }).matches.map((m) => m.id)).toContain('a1');
    });

    it('ranks exact name matches above token-only matches', async () => {
      vi.mocked(accountingApi.searchAccounts).mockResolvedValue({
        success: true,
        data: [
          makeAccount({ id: 'a1', code: '51103', nameAr: 'مصروفات الإنترنت والاتصالات' }),
          makeAccount({ id: 'a2', code: '51104', nameAr: 'صيانة أجهزة الاتصالات' }),
        ],
      });

      const result = await findTool('search.accounts').execute({ query: 'انترنت' }, ctx);
      const matches = (result as { matches: { id: string }[] }).matches;
      expect(matches[0]?.id).toBe('a1');
    });

    it('matches accounts by code prefix', async () => {
      vi.mocked(accountingApi.searchAccounts).mockResolvedValue({
        success: true,
        data: [makeAccount({ id: 'a1', code: '51103', nameAr: 'مصروفات الإنترنت والاتصالات' })],
      });

      const result = await findTool('search.accounts').execute({ query: '51103' }, ctx);
      expect((result as { matches: { id: string }[] }).matches[0]?.id).toBe('a1');
      // Phase-53: server pass answered — the full chart was never fetched.
      expect(accountingApi.searchAccounts).toHaveBeenCalledWith('c1', '51103');
      expect(accountingApi.getAccounts).not.toHaveBeenCalled();
    });

    it('suggests suitable expense accounts when nothing matches', async () => {
      // Regression (chat): "سداد اشتراك الانترنت" with NO internet account in
      // the chart → the agent should receive fallback expense suggestions and
      // post on the most suitable one instead of dead-ending.
      // Phase-53: server pass returns only the expense leaves; the fuzzy
      // miss then triggers the full-tree fallback (same suggestions).
      vi.mocked(accountingApi.searchAccounts).mockResolvedValue({
        success: true,
        data: [
          makeAccount({ id: 'a1', code: '52101', nameAr: 'رواتب الموظفين' }),
          makeAccount({ id: 'a2', code: '52201', nameAr: 'مصروفات الإيجار' }),
        ],
      });
      vi.mocked(accountingApi.getAccounts).mockResolvedValue({
        success: true,
        data: [
          makeAccount({ id: 'g1', code: '52', nameAr: 'مصاريف تشغيلية', isGroup: true }),
          makeAccount({ id: 'a1', code: '52101', nameAr: 'رواتب الموظفين' }),
          makeAccount({ id: 'a2', code: '52201', nameAr: 'مصروفات الإيجار' }),
          makeAccount({ id: 'a3', code: '11101', nameAr: 'الصندوق الرئيسي', type: 'asset' }),
        ],
      });

      const result = await findTool('search.accounts').execute({ query: 'اشتراك جوال غير موجود' }, ctx);

      expect(result).toMatchObject({ matches: [], totalMatches: 0 });
      const suggestions = (result as { suggestions?: { id: string }[] }).suggestions ?? [];
      // Only leaf ACTIVE expense accounts are suggested — never groups/assets
      expect(suggestions.map((s) => s.id)).toEqual(expect.arrayContaining(['a1', 'a2']));
      expect(suggestions.map((s) => s.id)).not.toContain('g1');
      expect(suggestions.map((s) => s.id)).not.toContain('a3');
      expect((result as { suggestionNote?: string }).suggestionNote).toBeTruthy();
    });
  });

  describe('error and edge cases', () => {
    it('returns error when API fails', async () => {
      vi.mocked(salesApi.getCustomersPaginated).mockResolvedValue({
        success: false,
        error: 'connection refused',
      });

      const result = await findTool('search.customers').execute({ query: 'test' }, ctx);

      expect(result).toMatchObject({ error: expect.stringContaining('connection') });
    });

    it('browses the head on empty query instead of erroring (no dead ends)', async () => {
      vi.mocked(salesApi.getCustomersPaginated).mockResolvedValue({
        success: true,
        data: {
          items: [
            { id: 'c1', name: 'شركة الأمل للتجارة', phone: '777111222', balance: 5000, code: 'CUST-001' },
            { id: 'c2', name: 'مؤسسة النور', phone: '777333444', balance: 0, code: 'CUST-002' },
          ],
          total: 2,
          page: 1,
          pageSize: 200,
          totalPages: 1,
        },
      });

      const result = (await findTool('search.customers').execute({ query: '' }, ctx)) as {
        matches: unknown[];
        suggestion?: string;
      };

      expect(result.matches).toHaveLength(2);
      expect(result.suggestion).toBeTruthy();
    });

    it('fetches before deciding on empty query (browse needs data)', async () => {
      vi.mocked(salesApi.getCustomersPaginated).mockResolvedValue({
        success: true,
        data: { items: [], total: 0, page: 1, pageSize: 200, totalPages: 0 },
      });
      await findTool('search.customers').execute({ query: '   ' }, ctx);
      expect(salesApi.getCustomersPaginated).toHaveBeenCalled();
    });
  });

  describe('return searches — permission-scoped split (P0-9 regression)', () => {
    // The old combined search.returns queried BOTH return kinds under
    // sales.view alone — purchase-return supplier names leaked. The split
    // tools each hit exactly one API and resolve entityName from the
    // customer/supplier OBJECT (mapReturnRow returns objects, not strings;
    // the old String(obj) never matched a name search and displayed
    // "[object Object]").
    it('search.sales_returns hits only the sales API and reads the customer object', async () => {
      vi.mocked(salesApi.getReturnsPaginated).mockResolvedValue({
        success: true,
        data: {
          items: [
            { id: 'r1', returnNumber: 'SRT-0001', status: 'posted', totalAmount: 500, customer: { id: 'c1', name: 'CUST-ALAMAL' } },
          ],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never);

      const result = (await findTool('search.sales_returns').execute({ query: 'ALAMAL' }, ctx)) as {
        matches: Array<{ id: string; entityName: string }>;
        totalMatches: number;
      };

      expect(purchasesApi.getReturns).not.toHaveBeenCalled();
      expect(result.totalMatches).toBe(1);
      expect(result.matches[0]).toMatchObject({ id: 'r1', entityName: 'CUST-ALAMAL' });
      expect(result.matches[0].entityName).not.toContain('[object Object]');
    });

    it('search.purchase_returns hits only the purchases API and reads the supplier object', async () => {
      vi.mocked(purchasesApi.getReturnsPaginated).mockResolvedValue({
        success: true,
        data: {
          items: [
            { id: 'r2', returnNumber: 'PRT-0001', status: 'draft', totalAmount: 900, supplier: { id: 's1', name: 'SUP-NUKHBA' } },
          ],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never);

      const result = (await findTool('search.purchase_returns').execute({ query: 'NUKHBA' }, ctx)) as {
        matches: Array<{ id: string; entityName: string }>;
        totalMatches: number;
      };

      expect(salesApi.getReturns).not.toHaveBeenCalled();
      expect(result.totalMatches).toBe(1);
      expect(result.matches[0]).toMatchObject({ id: 'r2', entityName: 'SUP-NUKHBA' });
    });

    it('the two tools are gated by their owning modules (no cross-leak)', () => {
      expect(findTool('search.sales_returns').permission).toBe('sales.view');
      expect(findTool('search.purchase_returns').permission).toBe('purchases.view');
    });
  });

  // ── Phase-43: server-side number passes beyond the newest-200 window ──
  describe('document-number server passes (Phase-43)', () => {
    it('search.quotations finds QTN-0007 outside the window via quotationNumber filter', async () => {
      vi.mocked(salesApi.getQuotationsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { quotationNumber?: string },
      ) => (filters?.quotationNumber
        ? {
            success: true,
            data: { items: [{ id: 'q-deep', quotationNumber: 'QTN-0007', customer: { name: 'شركة الأمل' }, totalAmount: 1200, status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'q-recent', quotationNumber: 'QTN-1000', customer: { name: 'مؤسسة النور' }, totalAmount: 900, status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.quotations').execute({ query: 'QTN-0007' }, ctx)) as {
        matches: Array<{ id: string; quotationNumber: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('q-deep');
      expect(result.matches[0].quotationNumber).toBe('QTN-0007');
      expect(salesApi.getQuotationsPaginated).toHaveBeenCalledWith('c1', 1, 200, { quotationNumber: 'QTN-0007' });

      // A pure-name query (no digit) must NOT pay for the server pass.
      vi.mocked(salesApi.getQuotationsPaginated).mockClear();
      await findTool('search.quotations').execute({ query: 'شركة الأمل' }, ctx);
      expect(vi.mocked(salesApi.getQuotationsPaginated)).toHaveBeenCalledTimes(1);
    });

    it('search.receipt_vouchers finds RV-0003 via the server search filter', async () => {
      vi.mocked(accountingApi.getReceiptVouchersPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'v-deep', voucherNumber: 'RV-0003', customerName: 'عميل قديم', amount: 500, status: 'posted' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'v-recent', voucherNumber: 'RV-1000', customerName: 'عميل جديد', amount: 700, status: 'posted' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.receipt_vouchers').execute({ query: 'RV-0003' }, ctx)) as {
        matches: Array<{ id: string; voucherNumber: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('v-deep');
      expect(accountingApi.getReceiptVouchersPaginated).toHaveBeenCalledWith(
        'c1', 1, 200, expect.objectContaining({ search: 'RV-0003' }),
      );
    });

    it('search.journal_entries finds JE-45 via the server reference filter', async () => {
      vi.mocked(accountingApi.getTransactionsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { reference?: string },
      ) => (filters?.reference
        ? {
            success: true,
            data: { items: [{ id: 'je-deep', reference: 'JE-45', description: 'قيد افتتاحي', date: '2025-01-01', totalAmount: 1000, status: 'posted', entries: [] }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'je-recent', reference: 'JE-999', description: 'قيد حديث', date: '2026-01-01', totalAmount: 2000, status: 'posted', entries: [] }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.journal_entries').execute({ query: 'JE-45' }, ctx)) as {
        matches: Array<{ id: string; reference: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('je-deep');
      expect(accountingApi.getTransactionsPaginated).toHaveBeenCalledWith('c1', 1, 200, { reference: 'JE-45' });
    });

    it('Phase-44: search.leads merges deep server hits beyond the window', async () => {
      vi.mocked(crmApi.getLeadsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'lead-deep', name: 'شركة المستقبل', phone: '777000111', status: 'new', estimatedValue: 5000 }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'lead-recent', name: 'مؤسسة النور', phone: '777222333', status: 'new', estimatedValue: 3000 }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.leads').execute({ query: 'شركة المستقبل' }, ctx)) as {
        matches: Array<{ id: string; name: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('lead-deep');
      expect(crmApi.getLeadsPaginated).toHaveBeenCalledWith('c1', 1, 200, { search: 'شركة المستقبل' });
    });

    it('Phase-44: search.work_orders migrates to paginated + exact WO- hit ranks first', async () => {
      vi.mocked(manufacturingApi.getWorkOrdersPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { orderNumber?: string },
      ) => (filters?.orderNumber
        ? {
            success: true,
            data: { items: [{ id: 'wo-deep', orderNumber: 'WO-0005', productName: 'كنافة', status: 'draft', quantity: 10, producedQuantity: 0, totalCost: 800 }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'wo-recent', orderNumber: 'WO-1000', productName: 'بسبوسة', status: 'draft', quantity: 5, producedQuantity: 0, totalCost: 400 }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.work_orders').execute({ query: 'WO-0005' }, ctx)) as {
        matches: Array<{ id: string; orderNumber: string }>;
      };
      expect(result.matches[0].id).toBe('wo-deep');
      expect(manufacturingApi.getWorkOrders).not.toHaveBeenCalled();
      expect(manufacturingApi.getWorkOrdersPaginated).toHaveBeenCalledWith('c1', 1, 200, { orderNumber: 'WO-0005' });
    });

    it('Phase-45: search.sales_returns migrates to paginated + exact SRT- hit ranks first', async () => {
      vi.mocked(salesApi.getReturnsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { returnNumber?: string },
      ) => (filters?.returnNumber
        ? {
            success: true,
            data: { items: [{ id: 'sr-deep', returnNumber: 'SRT-0007', status: 'posted', totalAmount: 500, customer: { id: 'c1', name: 'شركة الأمل' } }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'sr-recent', returnNumber: 'SRT-1000', status: 'posted', totalAmount: 900, customer: { id: 'c2', name: 'مؤسسة النور' } }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.sales_returns').execute({ query: 'SRT-0007' }, ctx)) as {
        matches: Array<{ id: string; returnNumber: string }>;
      };
      expect(result.matches[0].id).toBe('sr-deep');
      expect(salesApi.getReturns).not.toHaveBeenCalled();
      expect(salesApi.getReturnsPaginated).toHaveBeenCalledWith('c1', 1, 200, { returnNumber: 'SRT-0007' });
    });

    it('Phase-45: search.purchase_orders migrates to paginated + exact PO- hit ranks first', async () => {
      vi.mocked(purchasesApi.getOrdersPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { orderNumber?: string },
      ) => (filters?.orderNumber
        ? {
            success: true,
            data: { items: [{ id: 'po-deep', orderNumber: 'PO-0009', supplier: { name: 'مورد الأمل' }, status: 'confirmed', totalAmount: 3000 }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'po-recent', orderNumber: 'PO-1000', supplier: { name: 'مورد النور' }, status: 'draft', totalAmount: 1500 }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.purchase_orders').execute({ query: 'PO-0009' }, ctx)) as {
        matches: Array<{ id: string; orderNumber: string }>;
      };
      expect(result.matches[0].id).toBe('po-deep');
      expect(purchasesApi.getOrders).not.toHaveBeenCalled();
      expect(purchasesApi.getOrdersPaginated).toHaveBeenCalledWith('c1', 1, 200, { orderNumber: 'PO-0009' });
    });

    it('Phase-47: search.leaves merges deep server hits by employee name', async () => {
      vi.mocked(hrApi.getLeavesPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'lv-deep', employeeName: 'أحمد سالم', leaveType: 'annual', startDate: '2024-03-01', endDate: '2024-03-10', days: 10, status: 'approved' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'lv-recent', employeeName: 'خالد عمر', leaveType: 'sick', startDate: '2026-01-01', endDate: '2026-01-03', days: 3, status: 'pending' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.leaves').execute({ query: 'أحمد سالم' }, ctx)) as {
        matches: Array<{ id: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('lv-deep');
      expect(hrApi.getLeavesPaginated).toHaveBeenCalledWith('c1', 1, 200, { search: 'أحمد سالم' });
    });

    it('Phase-47: search.payroll_runs finds deep month/year via server equality filters', async () => {
      vi.mocked(hrApi.getPayrollRunsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { month?: number; year?: number },
      ) => (filters?.month !== undefined || filters?.year !== undefined
        ? {
            success: true,
            data: { items: [{ id: 'pr-deep', month: 3, year: 2024, totalAmount: 99000, status: 'posted' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'pr-recent', month: 11, year: 2026, totalAmount: 120000, status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.payroll_runs').execute({ query: 'شهر 3 2024' }, ctx)) as {
        matches: Array<{ id: string; month: number; year: number }>;
      };
      expect(result.matches[0].id).toBe('pr-deep');
      expect(result.matches[0]).toMatchObject({ month: 3, year: 2024 });
      expect(hrApi.getPayrollRunsPaginated).toHaveBeenCalledWith('c1', 1, 200, { month: 3, year: 2024 });
    });

    it('Phase-47: search.stock_movements merges deep server hits by product name', async () => {
      vi.mocked(inventoryApi.getInventoryTransactionsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'sm-deep', productName: 'سكر خشن', type: 'in', quantity: 50, warehouseName: 'الرئيسي', date: '2024-05-01' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'sm-recent', productName: 'أرز بسمتي', type: 'out', quantity: 5, warehouseName: 'الرئيسي', date: '2026-05-01' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.stock_movements').execute({ query: 'سكر خشن' }, ctx)) as {
        matches: Array<{ id: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('sm-deep');
      expect(inventoryApi.getInventoryTransactionsPaginated).toHaveBeenCalledWith('c1', 1, 200, { search: 'سكر خشن' });
    });

    it('Phase-48: search.stock_adjustments migrates to paginated + deep server hit', async () => {
      vi.mocked(inventoryApi.getStockAdjustmentsPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'adj-deep', productName: 'سكر خشن', warehouseName: 'الرئيسي', date: '2024-02-01', systemQty: 100, actualQty: 90, difference: -10, status: 'posted' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'adj-recent', productName: 'أرز بسمتي', warehouseName: 'الرئيسي', date: '2026-02-01', systemQty: 50, actualQty: 50, difference: 0, status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.stock_adjustments').execute({ query: 'سكر خشن' }, ctx)) as {
        matches: Array<{ id: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('adj-deep');
      expect(inventoryApi.getStockAdjustments).not.toHaveBeenCalled();
      expect(inventoryApi.getStockAdjustmentsPaginated).toHaveBeenCalledWith('c1', 1, 200, { search: 'سكر خشن' });
    });

    it('Phase-48: search.stock_transfers migrates to paginated + deep hit by transfer number', async () => {
      vi.mocked(inventoryApi.getStockTransfersPaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'tr-deep', transferNumber: 'TR-0009', reference: 'نقل قديم', fromWarehouseName: 'الرئيسي', toWarehouseName: 'الفرعي', totalQuantity: 25, date: '2024-03-01', status: 'posted' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'tr-recent', transferNumber: 'TR-1000', reference: 'نقل حديث', fromWarehouseName: 'الفرعي', toWarehouseName: 'الرئيسي', totalQuantity: 10, date: '2026-03-01', status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.stock_transfers').execute({ query: 'TR-0009' }, ctx)) as {
        matches: Array<{ id: string; reference: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('tr-deep');
      expect(inventoryApi.getStockTransfers).not.toHaveBeenCalled();
      expect(inventoryApi.getStockTransfersPaginated).toHaveBeenCalledWith('c1', 1, 200, { search: 'TR-0009' });
    });

    it('Phase-52: attendance by employee name (no date) searches across months and finds deep records', async () => {
      vi.mocked(hrApi.getAttendancePaginated).mockImplementation(async (
        _c: string, _p: number, _s: number, filters?: { search?: string },
      ) => (filters?.search
        ? {
            success: true,
            data: { items: [{ id: 'at-deep', employeeName: 'أحمد سالم', date: '2024-03-15', status: 'present', checkIn: '08:00', checkOut: '16:00' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }
        : {
            success: true,
            data: { items: [{ id: 'at-recent', employeeName: 'خالد عمر', date: '2026-12-01', status: 'present', checkIn: '08:00', checkOut: '16:00' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
          }) as never);

      const result = (await findTool('search.attendance').execute({ query: 'أحمد سالم' }, ctx)) as {
        matches: Array<{ id: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('at-deep');
      expect(hrApi.getAttendance).not.toHaveBeenCalled();
      expect(hrApi.getAttendancePaginated).toHaveBeenCalledWith('c1', 1, 200, { search: 'أحمد سالم' });
    });

    it('Phase-52: attendance with a date token stays on the month-directed fetch', async () => {
      vi.mocked(hrApi.getAttendance).mockResolvedValue({
        success: true,
        data: [{ id: 'at-month', employeeName: 'أحمد سالم', date: '2024-03-15', status: 'late', checkIn: '09:30', checkOut: '16:00' }],
      } as never);

      const result = (await findTool('search.attendance').execute({ query: 'حضور أحمد 2024-03-15' }, ctx)) as {
        matches: Array<{ id: string }>;
      };
      expect(result.matches.map((m) => m.id)).toContain('at-month');
      expect(hrApi.getAttendance).toHaveBeenCalledWith('c1', 3, 2024);
      expect(hrApi.getAttendancePaginated).not.toHaveBeenCalled();
    });

    it('Phase-48: empty query browses the head instead of erroring (both tools)', async () => {
      vi.mocked(inventoryApi.getStockAdjustmentsPaginated).mockResolvedValue({
        success: true,
        data: { items: [{ id: 'adj-1', productName: 'سكر', warehouseName: 'الرئيسي', date: '2026-01-01', systemQty: 10, actualQty: 10, difference: 0, status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
      } as never);
      const adj = (await findTool('search.stock_adjustments').execute({ query: '' }, ctx)) as { matches: unknown[]; suggestion?: string };
      expect(adj.matches).toHaveLength(1);
      expect(adj.suggestion).toBeTruthy();

      vi.mocked(inventoryApi.getStockTransfersPaginated).mockResolvedValue({
        success: true,
        data: { items: [{ id: 'tr-1', transferNumber: 'TR-1', reference: '', fromWarehouseName: 'أ', toWarehouseName: 'ب', totalQuantity: 3, date: '2026-01-01', status: 'draft' }], total: 1, page: 1, pageSize: 200, totalPages: 1 },
      } as never);
      const tr = (await findTool('search.stock_transfers').execute({ query: '  ' }, ctx)) as { matches: unknown[]; suggestion?: string };
      expect(tr.matches).toHaveLength(1);
      expect(tr.suggestion).toBeTruthy();
    });
  });
});
