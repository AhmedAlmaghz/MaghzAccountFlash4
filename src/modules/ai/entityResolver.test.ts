import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveEntitiesInText, clearEntityCache, needsEntityResolution, searchEntities } from './entityResolver';

vi.mock('@/modules/sales/api', () => ({
  salesApi: {
    getCustomersPaginated: vi.fn(),
    getQuotations: vi.fn(),
    getQuotationsPaginated: vi.fn(),
    getInvoices: vi.fn(),
    getInvoicesPaginated: vi.fn(),
    getReturns: vi.fn(),
  },
}));

vi.mock('@/modules/purchases/api', () => ({
  purchasesApi: {
    getSuppliersPaginated: vi.fn(),
    getInvoices: vi.fn(),
    getOrders: vi.fn(),
    getReturns: vi.fn(),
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

vi.mock('@/modules/hr/api', () => ({
  hrApi: {
    getEmployeesPaginated: vi.fn(),
  },
}));

vi.mock('@/modules/manufacturing/api', () => ({
  manufacturingApi: {
    getWorkOrders: vi.fn(),
    getWorkOrdersPaginated: vi.fn(),
    getBoms: vi.fn(),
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

vi.mock('@/core/api', () => ({
  getCashBoxes: vi.fn(async () => ({ success: true, data: [] })),
  getBanks: vi.fn(async () => ({ success: true, data: [] })),
}));

import { purchasesApi } from '@/modules/purchases/api';
import { salesApi } from '@/modules/sales/api';
import { accountingApi } from '@/modules/accounting/api';
import { crmApi } from '@/modules/crm/api';
import { manufacturingApi } from '@/modules/manufacturing/api';
import { useAuthStore } from '@/modules/auth/store';

const COMPANY = 'c1';

function mockSuppliers(names: string[]) {
  vi.mocked(purchasesApi.getSuppliersPaginated).mockResolvedValue({
    success: true,
    data: {
      items: names.map((name, i) => ({ id: `s${i}`, name, phone: '', balance: 0, code: `SUP-${i}` })),
      total: names.length,
      page: 1,
      pageSize: 200,
      totalPages: 1,
    },
  });
}

function mockCustomers(names: string[]) {
  vi.mocked(salesApi.getCustomersPaginated).mockResolvedValue({
    success: true,
    data: {
      items: names.map((name, i) => ({ id: `c${i}`, name, phone: '', balance: 0, code: `CUS-${i}` })),
      total: names.length,
      page: 1,
      pageSize: 200,
      totalPages: 1,
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // The resolver caches DB entities module-level with a 30s TTL — without
  // clearing it, tests would read stale entities from previous tests.
  clearEntityCache();
});

describe('entityResolver — guarded auto-correction', () => {
  it('REGRESSION: never corrects the name of a NEW supplier being defined via اسمه', async () => {
    // Chat transcript failure: existing supplier "الشجاع للتجارة"; user creates
    // a DIFFERENT supplier "الحمادي للتجارة" → old code rewrote the defined
    // name into "الحمادي الشجاع للتجارة".
    mockSuppliers(['الشجاع للتجارة']);

    const res = await resolveEntitiesInText(
      'قم باضافة مورد اسمه الحمادي للتجارة عنوانة شارع هايل حولة 20',
      COMPANY,
    );

    expect(res.corrections).toEqual([]);
    expect(res.text).toBe('قم باضافة مورد اسمه الحمادي للتجارة عنوانة شارع هايل حولة 20');
  });

  it('skips suffix-word matches when the canonical full name already appears verbatim', async () => {
    // Word "للتجارة" alone matches "الشجاع للتجارة" (substring shortcut),
    // but replacing it would duplicate the name ("الشجاع الشجاع للتجارة").
    mockSuppliers(['الشجاع للتجارة']);

    const res = await resolveEntitiesInText(
      'سجل فاتورة مشتريات من الشجاع للتجارة',
      COMPANY,
    );

    expect(res.corrections).toEqual([]);
    expect(res.text).toBe('سجل فاتورة مشتريات من الشجاع للتجارة');
  });

  it('never treats generic commercial suffixes as entity references', async () => {
    mockSuppliers(['الشجاع للتجارة', 'مؤسسة التاجر']);

    // "للتجارة" appears outside any definition zone and the full canonical
    // name is absent — still blocked because it is a generic trade suffix.
    const res = await resolveEntitiesInText('اشترِ من للتجارة اليوم', COMPANY);

    expect(res.corrections).toEqual([]);
  });

  it('still corrects genuine typos when referencing an existing supplier', async () => {
    mockSuppliers(['الشجاع']);

    const res = await resolveEntitiesInText('سجل فاتورة مشتريات من الشوجاع بقيمة 5000', COMPANY);

    expect(res.corrections).toHaveLength(1);
    expect(res.corrections[0]).toMatchObject({ type: 'supplier', original: 'الشوجاع', corrected: 'الشجاع' });
    expect(res.text).toBe('سجل فاتورة مشتريات من الشجاع بقيمة 5000');
  });

  it('protects typo-looking names inside definition zones (اسمه …)', async () => {
    // "الشوجاع" looks like a typo of existing "الشجاع" but the user is
    // DEFINING a new supplier with that exact name — must stay untouched.
    mockSuppliers(['الشجاع']);

    const res = await resolveEntitiesInText('اضافة مورد اسمه الشوجاع للتجارة', COMPANY);

    expect(res.corrections).toEqual([]);
    expect(res.text).toBe('اضافة مورد اسمه الشوجاع للتجارة');
  });

  it('corrects prepositional customer references ("لغدة" → "غدة")', async () => {
    mockCustomers(['غدة']);

    // "لغدة" (with preposition لام) strongly references customer "غدة"
    // (substring score 0.875 ≥ 0.75). The لام must NOT block the fix and the
    // replacement must not corrupt other words.
    const res = await resolveEntitiesInText('سجل فاتورة مبيعات لغدة', COMPANY);

    expect(res.corrections).toHaveLength(1);
    expect(res.corrections[0]).toMatchObject({ type: 'customer', original: 'لغدة', corrected: 'غدة' });
    expect(res.text).toBe('سجل فاتورة مبيعات غدة');
  });

  it('returns input text untouched when nothing matches', async () => {
    mockSuppliers(['الشجاع للتجارة']);
    mockCustomers(['مؤسسة غدرة التجارية']);

    const text = 'ما هو رصيد حساب المصروفات؟';
    const res = await resolveEntitiesInText(text, COMPANY);

    expect(res.corrections).toEqual([]);
    expect(res.text).toBe(text);
  });
});

describe('needsEntityResolution — filler gate (no DB fan-out for follow-ups)', () => {
  it('rejects pure follow-up fillers', () => {
    expect(needsEntityResolution('استمر')).toBe(false);
    expect(needsEntityResolution('تمام شكرا')).toBe(false);
    expect(needsEntityResolution('نعم واصل')).toBe(false);
    expect(needsEntityResolution('ok thanks')).toBe(false);
    expect(needsEntityResolution('')).toBe(false);
  });

  it('accepts messages holding a namable token', () => {
    expect(needsEntityResolution('أنشئ فاتورة')).toBe(true);
    expect(needsEntityResolution('سجل فاتورة مبيعات لغدة')).toBe(true);
    expect(needsEntityResolution('ما هو رصيد حساب المصروفات؟')).toBe(true);
  });

  it('filler-only follow-ups perform ZERO database queries', async () => {
    const res = await resolveEntitiesInText('استمر', COMPANY);

    expect(res.corrections).toEqual([]);
    expect(res.text).toBe('استمر');
    expect(vi.mocked(salesApi.getCustomersPaginated)).not.toHaveBeenCalled();
    expect(vi.mocked(purchasesApi.getSuppliersPaginated)).not.toHaveBeenCalled();
  });
});


describe('Phase-1 server-search fallback beyond the 200-row window', () => {
  beforeEach(() => {
    clearEntityCache();
    vi.clearAllMocks();
    useAuthStore.getState().logout();
    useAuthStore.getState().login({ id: 'admin-1', companyId: COMPANY, username: 'admin', email: 'a@b.com', role: 'admin', isActive: true } as never);
  });

  it('finds a customer outside the cached window via server search', async () => {
    vi.mocked(salesApi.getCustomersPaginated).mockImplementation(async (
      _companyId: string, _page: number, _size: number,
      filters?: { search?: string },
    ) => {
      if (filters?.search) {
        return {
          success: true,
          data: {
            items: [{ id: 'cust-deep', name: 'Amal Commerce Co', phone: '', balance: 0, code: 'C-999' }],
            total: 1, page: 1, pageSize: 200, totalPages: 1,
          },
        } as never;
      }
      return {
        success: true,
        data: {
          items: [{ id: 'cust-other', name: 'Noor Foundation', phone: '', balance: 0, code: 'C-1' }],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never;
    });

    const matches = await searchEntities('Amal Commerce Co', COMPANY, ['customer']);
    expect(matches[0]?.id).toBe('cust-deep');
    expect(matches[0].confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('does NOT server-search when the window already resolves confidently', async () => {
    vi.mocked(salesApi.getCustomersPaginated).mockResolvedValue({
      success: true,
      data: {
        items: [{ id: 'cust-1', name: 'Amal Commerce Co', phone: '', balance: 0, code: 'C-1' }],
        total: 1, page: 1, pageSize: 200, totalPages: 1,
      },
    } as never);

    const matches = await searchEntities('Amal Commerce Co', COMPANY, ['customer']);
    expect(matches[0]?.id).toBe('cust-1');
    expect(vi.mocked(salesApi.getCustomersPaginated)).toHaveBeenCalledTimes(1);
  });

  it('Phase-43: finds a quotation outside the window via the server number pass', async () => {
    vi.mocked(salesApi.getQuotationsPaginated).mockImplementation(async (
      _companyId: string, _page: number, _size: number,
      filters?: { quotationNumber?: string },
    ) => {
      if (filters?.quotationNumber) {
        return {
          success: true,
          data: {
            items: [{ id: 'q-deep', quotationNumber: 'QTN-0007', customerName: 'شركة الأمل', totalAmount: 1200, date: '2025-01-01', status: 'draft' }],
            total: 1, page: 1, pageSize: 200, totalPages: 1,
          },
        } as never;
      }
      return {
        success: true,
        data: {
          items: [{ id: 'q-recent', quotationNumber: 'QTN-1000', customerName: 'مؤسسة النور', totalAmount: 900, date: '2026-01-01', status: 'draft' }],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never;
    });

    const matches = await searchEntities('QTN-0007', COMPANY, ['quotation']);
    expect(matches[0]?.id).toBe('q-deep');
    expect(matches[0].confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('Phase-43: finds a receipt voucher outside the window via the server search pass', async () => {
    vi.mocked(accountingApi.getReceiptVouchersPaginated).mockImplementation(async (
      _companyId: string, _page: number, _size: number,
      filters?: { search?: string },
    ) => {
      if (filters?.search) {
        return {
          success: true,
          data: {
            items: [{ id: 'v-deep', voucherNumber: 'RV-0003', customerName: 'عميل قديم', amount: 500, date: '2025-02-01', status: 'posted' }],
            total: 1, page: 1, pageSize: 200, totalPages: 1,
          },
        } as never;
      }
      return {
        success: true,
        data: {
          items: [{ id: 'v-recent', voucherNumber: 'RV-1000', customerName: 'عميل جديد', amount: 700, date: '2026-02-01', status: 'posted' }],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never;
    });

    const matches = await searchEntities('RV-0003', COMPANY, ['receiptVoucher']);
    expect(matches[0]?.id).toBe('v-deep');
    expect(matches[0].confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('Phase-44: finds a work order outside the window via the server orderNumber pass', async () => {
    vi.mocked(manufacturingApi.getWorkOrdersPaginated).mockImplementation(async (
      _companyId: string, _page: number, _size: number,
      filters?: { orderNumber?: string },
    ) => {
      if (filters?.orderNumber) {
        return {
          success: true,
          data: {
            items: [{ id: 'wo-deep', orderNumber: 'WO-0005', productName: 'كنافة', quantity: 10, status: 'draft' }],
            total: 1, page: 1, pageSize: 200, totalPages: 1,
          },
        } as never;
      }
      return {
        success: true,
        data: {
          items: [{ id: 'wo-recent', orderNumber: 'WO-1000', productName: 'بسبوسة', quantity: 5, status: 'draft' }],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never;
    });

    const matches = await searchEntities('WO-0005', COMPANY, ['workOrder']);
    expect(matches[0]?.id).toBe('wo-deep');
    expect(matches[0].confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('Phase-44: finds a lead outside the window via the server search pass', async () => {
    vi.mocked(crmApi.getLeadsPaginated).mockImplementation(async (
      _companyId: string, _page: number, _size: number,
      filters?: { search?: string },
    ) => {
      if (filters?.search) {
        return {
          success: true,
          data: {
            items: [{ id: 'lead-deep', name: 'شركة المستقبل', phone: '777000111', status: 'new' }],
            total: 1, page: 1, pageSize: 200, totalPages: 1,
          },
        } as never;
      }
      return {
        success: true,
        data: {
          items: [{ id: 'lead-recent', name: 'مؤسسة النور', phone: '777222333', status: 'new' }],
          total: 1, page: 1, pageSize: 200, totalPages: 1,
        },
      } as never;
    });

    const matches = await searchEntities('شركة المستقبل', COMPANY, ['lead']);
    expect(matches[0]?.id).toBe('lead-deep');
    expect(matches[0].confidence).toBeGreaterThanOrEqual(0.55);
  });
});
