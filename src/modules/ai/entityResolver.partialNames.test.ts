import { describe, it, expect, vi, beforeEach } from 'vitest';
import { searchEntities, clearEntityCache } from './entityResolver';
import { resolveEntities } from './engine/entityService';
import { useAuthStore } from '@/modules/auth/store';

vi.mock('@/modules/sales/api', () => ({
  salesApi: {
    getCustomersPaginated: vi.fn(),
    getInvoicesPaginated: vi.fn(),
    getQuotationsPaginated: vi.fn(),
  },
}));
vi.mock('@/modules/purchases/api', () => ({
  purchasesApi: {
    getSuppliersPaginated: vi.fn(),
    getInvoicesPaginated: vi.fn(),
  },
}));
vi.mock('@/modules/inventory/api', () => ({
  inventoryApi: {
    getProductsPaginated: vi.fn(),
    getWarehouses: vi.fn(),
  },
}));
vi.mock('@/modules/accounting/api', () => ({
  accountingApi: {
    getAccounts: vi.fn(),
    getReceiptVouchersPaginated: vi.fn(),
    getPaymentVouchersPaginated: vi.fn(),
  },
}));
vi.mock('@/modules/hr/api', () => ({ hrApi: { getEmployeesPaginated: vi.fn() } }));
vi.mock('@/modules/manufacturing/api', () => ({
  manufacturingApi: {
    getWorkOrdersPaginated: vi.fn(),
    getBomsPaginated: vi.fn(),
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
vi.mock('@/core/api', () => ({ getCashBoxes: vi.fn(async () => ({ success: true, data: [] })) }));

import { salesApi } from '@/modules/sales/api';
import { inventoryApi } from '@/modules/inventory/api';
import { accountingApi } from '@/modules/accounting/api';

const COMPANY = '00000000-0000-0000-0000-0000000000aa';
const page = (items: unknown[], total = items.length) => ({
  success: true as const,
  data: { items, total, page: 1, pageSize: 200, totalPages: 1 },
});

beforeEach(() => {
  vi.clearAllMocks();
  clearEntityCache();
  useAuthStore.getState().logout();
  useAuthStore.getState().login({
    id: 'admin', companyId: COMPANY, username: 'admin', email: 'a@b.c', role: 'super_admin', isActive: true,
  } as never);
});

describe('entityResolver — real partial-name resolution for customers/suppliers/products/accounts', () => {
  it('finds a customer by surname fragment or name part without ال', async () => {
    vi.mocked(salesApi.getCustomersPaginated).mockImplementation(async (_c, _p, _s, filters) => {
      const rows = [
        { id: 'c1', code: 'C-1', name: 'محمد الأحمدي', phone: '777000111' },
        { id: 'c2', code: 'C-2', name: 'مؤسسة الحمادي للتجارة', phone: '777000222' },
        { id: 'c3', code: 'C-3', name: 'شركة الأمل', phone: '777000333' },
      ];
      const f = filters?.search ? rows.filter((r) => r.name.includes(filters.search)) : rows;
      return page(f, rows.length) as never;
    });

    const r1 = await searchEntities('الأحمدي', COMPANY, ['customer']);
    expect(r1[0]?.id).toBe('c1');
    expect(r1[0].confidence).toBeGreaterThanOrEqual(0.85);

    clearEntityCache();
    const r2 = await searchEntities('حمادي', COMPANY, ['customer']);
    expect(r2[0]?.id).toBe('c2');
  });

  it('resolves cross-script Latin accents ("Lumiere" finds "Café Lumière")', async () => {
    vi.mocked(salesApi.getCustomersPaginated).mockImplementation(async (_c, _p, _s, filters) => {
      const all = [{ id: 'fr1', code: 'FR-1', name: 'Café Lumière Distribution', phone: '' }];
      const rows = filters?.search ? all : all;
      return page(rows, 1) as never;
    });
    const r = await searchEntities('Lumiere', COMPANY, ['customer']);
    expect(r[0]?.id).toBe('fr1');
    expect(r[0].confidence).toBeGreaterThanOrEqual(0.85);
  });

  it('detects a page-2 twin when a partial name ("محمد") looks unique inside page 1', async () => {
    vi.mocked(salesApi.getCustomersPaginated).mockImplementation(async (_c, _p, _s, filters) => {
      if (filters?.search) {
        // Server ILIKE returns BOTH twins matching "محمد" across the whole table.
        const term = filters.search;
        const allMatches = [
          { id: 'c1', code: 'C-1', name: 'محمد الأحمدي', phone: '' },
          { id: 'c2', code: 'C-2', name: 'محمد سالم', phone: '' },
        ].filter((r) => r.name.includes(term));
        return page(allMatches, 250) as never;
      }
      // Window page 1 has ONLY one محمد (plus unrelated customers), total=250 rows.
      return page([
        { id: 'c1', code: 'C-1', name: 'محمد الأحمدي', phone: '' },
        { id: 'c9', code: 'C-9', name: 'خالد العتيبي', phone: '' },
      ], 250) as never;
    });

    const [r] = await resolveEntities([{ text: 'محمد', kind: 'customer' }], COMPANY, { jevFallback: false });
    expect(r.status).toBe('confirm');
    expect(r.candidates.map((c) => c.id)).toEqual(expect.arrayContaining(['c1', 'c2']));
    expect(r.id).toBeNull(); // never silently bind one twin
  });

  it('matches products by SKU code or barcode (fields previously ignored by resolver)', async () => {
    vi.mocked(inventoryApi.getProductsPaginated).mockImplementation(async (_c, _p, _s, filters) => {
      const products = [
        { id: 'p1', code: 'P-001', sku: 'TUN-12', barcode: '62810001', nameAr: 'تونة قطع كبير', salePrice: 10, costPrice: 7 },
        { id: 'p2', code: 'P-002', sku: 'OIL-5', barcode: '62810002', nameAr: 'زيت زيتون', salePrice: 20, costPrice: 14 },
      ];
      const s = filters?.search ?? '';
      const filtered = s ? products.filter((p) => `${p.code} ${p.sku} ${p.barcode} ${p.nameAr}`.includes(s)) : products;
      return page(filtered, 2) as never;
    });
    const bySku = await searchEntities('TUN-12', COMPANY, ['product']);
    expect(bySku[0]?.id).toBe('p1');
    expect(bySku[0].confidence).toBeGreaterThanOrEqual(0.95);

    clearEntityCache();
    const byBarcode = await searchEntities('62810002', COMPANY, ['product']);
    expect(byBarcode[0]?.id).toBe('p2');
  });

  it('matches accounts by exact code and partial name, and never misfires on short code "1" inside amounts', async () => {
    vi.mocked(accountingApi.getAccounts).mockResolvedValue({
      success: true,
      data: [
        {
          id: 'acc-root', code: '1', nameAr: 'الأصول', type: 'asset', isGroup: true, isActive: true,
          children: [
            { id: 'acc-cash', code: '11101', nameAr: 'الصندوق الرئيسي', type: 'asset', isGroup: false, isActive: true },
          ],
        },
        { id: 'acc-net', code: '52301', nameAr: 'مصروفات الإنترنت والاتصالات', type: 'expense', isGroup: false, isActive: true },
      ],
    } as never);

    const byCode = await searchEntities('52301', COMPANY, ['account']);
    expect(byCode[0]?.id).toBe('acc-net');
    expect(byCode[0].confidence).toBeGreaterThanOrEqual(0.98);

    clearEntityCache();
    const byPartial = await searchEntities('الإنترنت', COMPANY, ['account']);
    expect(byPartial[0]?.id).toBe('acc-net');

    clearEntityCache();
    const withOneInAmount = await searchEntities('مصروفات بقيمة 1200', COMPANY, ['account']);
    expect(withOneInAmount.find((m) => m.id === 'acc-root' && m.confidence >= 0.9)).toBeUndefined();
  });
});
