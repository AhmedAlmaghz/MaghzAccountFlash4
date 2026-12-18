import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isElectronPg } from '@/core/database/adapters';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

vi.mock('@/core/utils/validation', () => {
  const mockSchema = () => ({});
  mockSchema.optional = () => mockSchema;
  mockSchema.min = () => mockSchema;
  mockSchema.uuid = () => mockSchema;
  return {
    validateInput: vi.fn(() => ({ success: true })),
    idCompanySchema: mockSchema,
    companyIdSchema: mockSchema,
    uuidSchema: mockSchema,
    createTransactionSchema: mockSchema,
    createReceiptVoucherSchema: mockSchema,
    createPaymentVoucherSchema: mockSchema,
  };
});

vi.mock('@/core/utils/pagination', () => ({
  clampPageArgs: vi.fn((p: number, ps: number) => ({ page: p, pageSize: ps, offset: (p - 1) * ps })),
  paginatedResult: vi.fn((items: unknown[], total: number, p: number, ps: number) => ({
    items,
    total,
    page: p,
    pageSize: ps,
    totalPages: Math.max(1, Math.ceil(total / ps)),
  })),
}));

vi.mock('@/core/api', () => ({
  getNextDocumentNumber: vi.fn(),
  getCompanyById: vi.fn(),
  getDefaultAccountId: vi.fn(),
}));

vi.mock('@/core/utils/currencyConverter', () => ({
  YER_CODE: 'YER',
}));

// The service layer is mocked (accounting/api.ts reads accountingService for
// the three report statements). Phase 102 deleted the dead write-side methods
// from AccountingService — delegation to the service for posting is now
// structurally impossible, so there is nothing to assert against here.
vi.mock('./services', () => ({
  accountingService: {},
}));

import { accountingApi } from './api';
import { getDbAdapter } from '@/core/database/adapters';

function makeMockAdapter(queryImpl: (sql: string, params: unknown[]) => Promise<{ success: boolean; rows?: unknown[]; error?: string }>) {
  return {
    query: vi.fn(queryImpl),
    // Transactional batch executes each statement through the same mocked
    // query impl so tests keep asserting on SQL/params exactly as before.
    transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      try {
        const results = [];
        for (const q of queries) {
          const r = await queryImpl(q.sql, q.params || []);
          if (!r.success) return { success: false, error: r.error };
          const rc = (r as { rowCount?: number }).rowCount;
          results.push({ rows: r.rows || [], rowCount: rc ?? r.rows?.length ?? 0 });
        }
        return { success: true, results };
      } catch (e) {
        return { success: false, error: String(e) };
      }
    }),
  };
}

describe('accountingApi.applyPaymentToInvoice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('updates invoice paid_amount and decrements customer balance for receipt', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (/FROM sales_invoices WHERE/.test(sql)) {
        return { success: true, rows: [{ total_amount: 1000, paid_amount: 0, status: 'posted' }] };
      }
      if (sql.startsWith('WITH updated AS')) {
        return { success: true, rows: [{ customer_id: 'cust-1', total_amount: 1000, paid_amount: 250, currency_code: 'YER' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 250, 250, 'receipt', 'user-1');
    expect(res.success).toBe(true);
    const cteQuery = queries.find(q => q.startsWith('WITH updated AS'))!;
    expect(cteQuery).toMatch(/paid_amount = COALESCE\(i\.paid_amount, 0\) \+ \$1/);
    expect(cteQuery).toMatch(/base_currency_paid = COALESCE\(i\.base_currency_paid, 0\) \+ \$2/);
    expect(cteQuery).toMatch(/CASE.*paid.*THEN\s+'paid'/is);
    expect(queries.some(q => q.includes('UPDATE customers'))).toBe(true);
  });

  it('sets invoice status to paid when fully paid (via CTE CASE)', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (/FROM sales_invoices WHERE/.test(sql)) {
        return { success: true, rows: [{ total_amount: 1000, paid_amount: 0, status: 'posted' }] };
      }
      if (sql.startsWith('WITH updated AS')) {
        return { success: true, rows: [{ customer_id: 'cust-1', total_amount: 1000, paid_amount: 1000, currency_code: 'YER' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 1000, 1000, 'receipt', 'user-1');
    expect(res.success).toBe(true);
    const cteQuery = queries.find(q => q.startsWith('WITH updated AS'))!;
    expect(cteQuery).toMatch(/'paid'/);
  });

  it('sets invoice status to partially_paid when partially paid (via CTE CASE)', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (/FROM sales_invoices WHERE/.test(sql)) {
        return { success: true, rows: [{ total_amount: 1000, paid_amount: 0, status: 'posted' }] };
      }
      if (sql.startsWith('WITH updated AS')) {
        return { success: true, rows: [{ customer_id: 'cust-1', total_amount: 1000, paid_amount: 500, currency_code: 'YER' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 500, 500, 'receipt', 'user-1');
    expect(res.success).toBe(true);
    const cteQuery = queries.find(q => q.startsWith('WITH updated AS'))!;
    expect(cteQuery).toMatch(/'partially_paid'/);
  });

  it('decrements supplier balance for payment voucher (Phase 0: sign fix)', async () => {
    // A payment REDUCES what we owe the supplier — the old `+applied`
    // inverted AP (every live path decrements supplier balance on payment).
    const captured: Array<{ sql: string; params?: unknown[] }> = [];
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      queries.push(sql);
      captured.push({ sql, params });
      if (/FROM purchase_invoices WHERE/.test(sql)) {
        return { success: true, rows: [{ total_amount: 1000, paid_amount: 0, status: 'posted' }] };
      }
      // The atomic statement is a single UPDATE — PG reports rowCount 1.
      return { success: true, rows: [], rowCount: sql.includes('WITH updated AS') ? 1 : 0 };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.applyPaymentToInvoice('pv-1', 'comp-1', 'pinv-1', 1000, 1000, 'payment', 'user-1');
    expect(res.success).toBe(true);
    // Atomic contract: invoice CTE + supplier balance update compose into a
    // SINGLE statement so both effects commit or roll back together.
    const stmt = queries.find(q => q.includes('WITH updated AS'));
    expect(stmt).toBeDefined();
    expect(stmt).toContain('UPDATE purchase_invoices');
    expect(stmt).toContain('UPDATE suppliers');
    // balance delta (5th param) must DECREMENT the supplier balance
    const cteParams = captured.find(q => q.sql.includes('WITH updated AS'))?.params;
    expect(cteParams?.[4]).toBe(-1000);
  });

  it('rejects application above the invoice outstanding (Phase 0: cap)', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (/FROM sales_invoices WHERE/.test(sql)) {
        return { success: true, rows: [{ total_amount: 1000, paid_amount: 900, status: 'partially_paid' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 500, 500, 'receipt', 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/exceeds the invoice outstanding/i);
    expect(queries.some(q => q.startsWith('WITH updated AS'))).toBe(false);
  });

  it('returns error if invoice not found', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 100, 100, 'receipt', 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not found/i);
  });

  it('Phase-65: desktop path applies via ONE RPC call with no renderer queries', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const applyPaymentToInvoice = vi.fn(async () => ({
      success: true,
      rows: [{
        voucher_found: 1, voucher_invoice_id: 'inv-1', voucher_amount_applied: 0,
        inv_found: 1, inv_status: 'posted', inv_total: 1000, inv_paid: 0,
        updated: 1, party_updated: 1,
      }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { applyPaymentToInvoice } },
    });
    try {
      const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 250, 250, 'receipt', 'user-1');
      expect(res.success).toBe(true);
      expect(applyPaymentToInvoice).toHaveBeenCalledTimes(1);
      expect(applyPaymentToInvoice).toHaveBeenCalledWith(expect.objectContaining({
        voucherId: 'rv-1', invoiceId: 'inv-1', amountApplied: 250, voucherType: 'receipt',
      }));
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-65: duplicate application is a success no-op BEFORE the cancelled check (precedence preserved)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const applyPaymentToInvoice = vi.fn(async () => ({
      success: true,
      rows: [{
        voucher_found: 1, voucher_invoice_id: 'inv-1', voucher_amount_applied: 500,
        inv_found: 1, inv_status: 'cancelled', inv_total: 1000, inv_paid: 0,
        updated: 0, party_updated: 0,
      }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { applyPaymentToInvoice } },
    });
    try {
      const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 500, 500, 'receipt', 'user-1');
      expect(res.success).toBe(true);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-65: exceeds-outstanding from the RPC snapshot refuses with the computed outstanding', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const applyPaymentToInvoice = vi.fn(async () => ({
      success: true,
      rows: [{
        voucher_found: 0, voucher_invoice_id: '', voucher_amount_applied: 0,
        inv_found: 1, inv_status: 'partially_paid', inv_total: 1000, inv_paid: 900,
        updated: 0, party_updated: 0,
      }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { applyPaymentToInvoice } },
    });
    try {
      const res = await accountingApi.applyPaymentToInvoice('rv-1', 'comp-1', 'inv-1', 500, 500, 'receipt', 'user-1');
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/exceeds the invoice outstanding \(100\)/i);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('accountingApi.createReceiptVoucher with payment application', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('applies payment to invoice when invoiceId and amountApplied are provided', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (sql.startsWith('INSERT INTO receipt_vouchers')) {
        return { success: true, rows: [] };
      }
      if (sql.includes('UPDATE sales_invoices')) {
        return { success: true, rows: [{ total_amount: 1000, paid_amount: 250 }] };
      }
      if (sql.includes('SELECT customer_id')) {
        return { success: true, rows: [{ customer_id: 'cust-1' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: 'comp-1',
      voucherNumber: 'RV-001',
      date: '2026-06-01',
      customerId: 'cust-1',
      customerName: 'Cust 1',
      invoiceId: 'inv-1',
      amount: 250,
      amountApplied: 250,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');

    expect(res.success).toBe(true);
    // Draft vouchers are inert — invoice/balance moves happen only when posted.
    expect(queries.some(q => q.includes('UPDATE sales_invoices'))).toBe(false);
  });

  it('does not apply payment when amountApplied is 0', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (sql.startsWith('INSERT INTO receipt_vouchers')) {
        return { success: true, rows: [] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: 'comp-1',
      voucherNumber: 'RV-001',
      date: '2026-06-01',
      customerId: 'cust-1',
      customerName: 'Cust 1',
      amount: 100,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');

    expect(res.success).toBe(true);
    expect(queries.some(q => q.includes('UPDATE sales_invoices'))).toBe(false);
  });

  it('rejects when amountApplied exceeds amount', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: 'comp-1',
      voucherNumber: 'RV-001',
      date: '2026-06-01',
      customerId: 'cust-1',
      customerName: 'Cust 1',
      amount: 100,
      amountApplied: 200,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/amount applied/i);
  });

  it('Phase-67: desktop draft creation goes through ONE createReceiptVoucher RPC with no JE/allocation', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const createReceiptVoucher = vi.fn(async (p: { voucher: { id: string } }) => ({
      success: true, rows: [{ id: p.voucher.id }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { createReceiptVoucher } },
    });
    try {
      const res = await accountingApi.createReceiptVoucher({
        companyId: 'comp-1', voucherNumber: 'RV-001', date: '2026-06-01',
        customerId: 'cust-1', customerName: 'Cust 1', amount: 100,
        paymentMethod: 'cash', status: 'draft',
      } as never, 'user-1');
      expect(res.success).toBe(true);
      expect(createReceiptVoucher).toHaveBeenCalledTimes(1);
      const sent = (createReceiptVoucher.mock.calls[0][0] as { voucher: Record<string, unknown> }).voucher;
      expect(sent.je).toBeNull();
      expect(sent.fxJe).toBeNull();
      expect(sent.invoiceAllocation).toBeNull();
      expect(sent.status).toBe('draft');
      expect(res.id).toBe(sent.id);
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-67: desktop posted creation sends JE spec + allocation + FX spec with invoice-rate accrual', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const ACC: Record<string, string> = {
      default_cash: 'acc-cash', default_debtors: 'acc-debtors', default_exchange_difference: 'acc-fx',
    };
    const getDefaultAccountId = vi.fn(async (p: { functionKey: string }) => ({
      success: true, rows: [{ account_id: ACC[p.functionKey] }],
    }));
    const invoiceForVoucherApplication = vi.fn(async () => ({
      success: true,
      rows: [{ total_amount: 1000, paid_amount: 0, status: 'posted', currency_code: 'YER', exchange_rate: 2, base_currency_amount: 2000 }],
    }));
    const createReceiptVoucher = vi.fn(async (p: { voucher: { id: string } }) => ({
      success: true, rows: [{ id: p.voucher.id }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { core: { getDefaultAccountId }, accounting: { createReceiptVoucher, invoiceForVoucherApplication } },
    });
    try {
      const res = await accountingApi.createReceiptVoucher({
        companyId: 'comp-1', voucherNumber: 'RV-001', date: '2026-06-01',
        customerId: 'cust-1', customerName: 'Cust 1', invoiceId: 'inv-1',
        amount: 250, amountApplied: 250, exchangeRate: 1,
        paymentMethod: 'cash', status: 'posted',
      } as never, 'user-1');
      expect(res.success, res.error || '').toBe(true);
      expect(invoiceForVoucherApplication).toHaveBeenCalledWith({ id: 'inv-1', kind: 'sales' });
      const sent = (createReceiptVoucher.mock.calls[0][0] as { voucher: Record<string, unknown> }).voucher;
      const je = sent.je as { entries: Array<{ accountId: string; debit: number; credit: number }>; reference: string };
      expect(je.reference).toBe('RV-001');
      expect(je.entries[0]).toEqual(expect.objectContaining({ accountId: 'acc-cash', debit: 250, credit: 0 }));
      expect(je.entries[1]).toEqual(expect.objectContaining({ accountId: 'acc-debtors', debit: 0, credit: 250 }));
      // Invoice rate 2000/1000 = 2 → base applied 500 at invoice rate;
      // moved base at payment rate 250 → FX difference JE 250.
      expect(sent.invoiceAllocation).toEqual({ invoiceId: 'inv-1', amountApplied: 250, invoiceBaseApplied: 500 });
      const fx = sent.fxJe as { reference: string; entries: Array<{ accountId: string; debit: number; credit: number }> };
      expect(fx.reference).toBe('RV-001-FX');
      expect(fx.entries[0]).toEqual(expect.objectContaining({ accountId: 'acc-fx', debit: 250 }));
      expect(fx.entries[1]).toEqual(expect.objectContaining({ accountId: 'acc-debtors', credit: 250 }));
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-67: idempotency conflict from the RPC returns the EXISTING voucher id', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getReceiptVoucherByIdempotencyKey = vi.fn(async () => ({ success: true, rows: [] }));
    const createReceiptVoucher = vi.fn(async () => ({ success: true, rows: [{ id: 'existing-9', conflicted: 1 }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { createReceiptVoucher, getReceiptVoucherByIdempotencyKey } },
    });
    try {
      const res = await accountingApi.createReceiptVoucher({
        companyId: 'comp-1', voucherNumber: 'RV-001', date: '2026-06-01',
        customerId: 'cust-1', customerName: 'Cust 1', amount: 100,
        paymentMethod: 'cash', status: 'draft', idempotencyKey: 'k1',
      } as never, 'user-1');
      expect(getReceiptVoucherByIdempotencyKey).toHaveBeenCalledWith({ key: 'k1' });
      expect(res.success).toBe(true);
      expect(res.id).toBe('existing-9');
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('accountingApi.deleteTransaction — draft-only guard (P1 regression)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects deletion of POSTED transactions (reversal workflow, never DELETE)', async () => {
    // P1: deleting a posted transaction cascades its JEs and retroactively
    // changes SUM(journal_entries) while the balance mirror keeps the bump.
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.startsWith('SELECT')) {
        return { success: true, rows: [{ status: 'posted' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deleteTransaction(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000001',
      'سبب تجريبي',
    );
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/عكسي|مرحّل/);
    expect(adapter.query).not.toHaveBeenCalledWith(
      expect.stringMatching(/^DELETE FROM transactions/),
      expect.anything(),
    );
  });

  it('allows deletion of DRAFT transactions', async () => {
    let deleteCalled = false;
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.startsWith('SELECT')) {
        return { success: true, rows: [{ status: 'draft' }] };
      }
      if (sql.startsWith('UPDATE')) {
        deleteCalled = sql.includes('deleted_at = NOW()');
        return { success: true, rows: [{ id: '00000000-0000-0000-0000-000000000001' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deleteTransaction(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000001',
      'سبب تجريبي',
    );
    expect(res.success).toBe(true);
    expect(deleteCalled).toBe(true);
  });

  it('Phase-60: desktop path runs the guarded RPC delete and maps its counts to the same refusals', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const deleteTransaction = vi.fn()
      .mockResolvedValueOnce({ success: true, rows: [{ found: 1, status: 'posted', deleted_at: '', deleted: 0 }] })
      .mockResolvedValueOnce({ success: true, rows: [{ found: 1, status: 'draft', deleted_at: '', deleted: 1 }] });
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { deleteTransaction } },
    });
    try {
      const posted = await accountingApi.deleteTransaction(
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000001',
        'سبب تجريبي',
      );
      expect(posted.success).toBe(false);
      expect(String(posted.error)).toMatch(/عكسي|مرحّل/);
      const draft = await accountingApi.deleteTransaction(
        '00000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000001',
        'سبب تجريبي',
      );
      expect(draft.success).toBe(true);
      expect(deleteTransaction).toHaveBeenCalledTimes(2);
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('accountingApi.deleteReceiptVoucher with applied payment protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects deletion of POSTED vouchers outright (Phase 0: reversal only)', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ invoice_id: null, amount_applied: 0, base_currency_applied: 0, status: 'posted' }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deleteReceiptVoucher('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'سبب تجريبي');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/posted voucher/i);
  });

  it('rejects deletion when amountApplied > 0 (would break invoice balance)', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ invoice_id: 'inv-1', amount_applied: 250, base_currency_applied: 250, status: 'draft' }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deleteReceiptVoucher('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'سبب تجريبي');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/applied payment/i);
  });

  it('allows deletion when amountApplied is 0 (no payment linked)', async () => {
    let deleteCalled = false;
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.startsWith('SELECT')) {
        return { success: true, rows: [{ invoice_id: null, amount_applied: 0, base_currency_applied: 0, status: 'draft' }] };
      }
      if (sql.startsWith('UPDATE')) {
        deleteCalled = sql.includes('deleted_at = NOW()');
        return { success: true, rows: [{ id: '00000000-0000-0000-0000-000000000001' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deleteReceiptVoucher('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'سبب تجريبي');
    expect(res.success).toBe(true);
    expect(deleteCalled).toBe(true);
  });
});

describe('accountingApi.deletePaymentVoucher with applied payment protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects deletion of POSTED vouchers outright (Phase 0: reversal only)', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ invoice_id: 'pinv-1', amount_applied: 500, base_currency_applied: 500, status: 'posted' }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deletePaymentVoucher('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'سبب تجريبي');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/posted voucher/i);
  });

  it('rejects deletion when amountApplied > 0', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ invoice_id: 'pinv-1', amount_applied: 500, base_currency_applied: 500, status: 'draft' }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.deletePaymentVoucher('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'سبب تجريبي');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/applied payment/i);
  });
});

describe('accountingApi.updateReceiptVoucher with posted status protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects modifying invoiceId on posted voucher', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ status: 'posted', amount_applied: 100, base_currency_applied: 100, invoice_id: 'inv-1' }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateReceiptVoucher(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000001',
      'user-1',
      { invoiceId: 'inv-2' } as never
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/posted voucher/i);
  });

  it('rejects modifying amountApplied on posted voucher', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ status: 'posted', amount_applied: 100, base_currency_applied: 100, invoice_id: 'inv-1' }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateReceiptVoucher(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000001',
      'user-1',
      { amountApplied: 200 } as never
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/posted voucher/i);
  });

  it('allows modifying other fields on posted voucher', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (sql.startsWith('SELECT')) {
        return { success: true, rows: [{ status: 'posted', amount_applied: 100, base_currency_applied: 100, invoice_id: 'inv-1' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateReceiptVoucher(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000001',
      'user-1',
      { notes: 'Updated notes' } as never
    );
    expect(res.success).toBe(true);
    expect(queries.some(q => q.startsWith('UPDATE'))).toBe(true);
  });
});

describe('accountingApi.create vouchers with empty/undefined optional UUIDs (defense-in-depth)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('createReceiptVoucher: converts undefined invoiceId to null in SQL params', async () => {
    const capturedParams: unknown[][] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (sql.startsWith('INSERT INTO receipt_vouchers')) {
        capturedParams.push(params as unknown[]);
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: '00000000-0000-0000-0000-000000000001',
      voucherNumber: 'RV-EMPTY',
      date: '2026-06-29',
      customerId: '00000000-0000-0000-0000-000000000010',
      customerName: 'Cust',
      amount: 50000,
      amountApplied: 0,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');
    expect(res.success).toBe(true);
    expect(capturedParams[0][5]).toBeNull();
  });

  it('createPaymentVoucher: converts empty string supplierId to null (PG uuid error prevention)', async () => {
    const capturedParams: unknown[][] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (sql.startsWith('INSERT INTO payment_vouchers')) {
        capturedParams.push(params as unknown[]);
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createPaymentVoucher({
      companyId: '00000000-0000-0000-0000-000000000001',
      voucherNumber: 'PV-EMPTY',
      date: '2026-06-29',
      supplierId: '' as never,
      expenseAccountId: '00000000-0000-0000-0000-000000000099',
      amount: 50000,
      amountApplied: 0,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');
    expect(res.success).toBe(true);
    expect(capturedParams[0][4]).toBeNull();
    expect(capturedParams[0][6]).toBe('00000000-0000-0000-0000-000000000099');
  });

  it('createPaymentVoucher: rejects when both supplierId and expenseAccountId are missing', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createPaymentVoucher({
      companyId: '00000000-0000-0000-0000-000000000001',
      voucherNumber: 'PV-NO-PARTY',
      date: '2026-06-29',
      amount: 50000,
      amountApplied: 0,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/supplier or expense account/i);
  });

  it('Phase-68: desktop draft creation goes through ONE createPaymentVoucher RPC with no JE/allocation', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const createPaymentVoucher = vi.fn(async (p: { voucher: { id: string } }) => ({
      success: true, rows: [{ id: p.voucher.id }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { createPaymentVoucher } },
    });
    try {
      const res = await accountingApi.createPaymentVoucher({
        companyId: 'comp-1', voucherNumber: 'PV-001', date: '2026-06-01',
        supplierId: 'sup-1', amount: 300, amountApplied: 0,
        paymentMethod: 'cash', status: 'draft',
      } as never, 'user-1');
      expect(res.success).toBe(true);
      expect(createPaymentVoucher).toHaveBeenCalledTimes(1);
      const sent = (createPaymentVoucher.mock.calls[0][0] as { voucher: Record<string, unknown> }).voucher;
      expect(sent.je).toBeNull();
      expect(sent.fxJe).toBeNull();
      expect(sent.invoiceAllocation).toBeNull();
      expect(sent.supplierId).toBe('sup-1');
      expect(res.id).toBe(sent.id);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-68: desktop posted creation sends JE spec + allocation + FX spec with invoice-rate accrual', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const ACC: Record<string, string> = {
      default_cash: 'acc-cash', default_creditors: 'acc-creditors', default_exchange_difference: 'acc-fx',
    };
    const getDefaultAccountId = vi.fn(async (p: { functionKey: string }) => ({
      success: true, rows: [{ account_id: ACC[p.functionKey] }],
    }));
    const invoiceForVoucherApplication = vi.fn(async () => ({
      success: true,
      rows: [{ total_amount: 1000, paid_amount: 0, status: 'posted', currency_code: 'YER', exchange_rate: 2, base_currency_amount: 2000 }],
    }));
    const createPaymentVoucher = vi.fn(async (p: { voucher: { id: string } }) => ({
      success: true, rows: [{ id: p.voucher.id }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { core: { getDefaultAccountId }, accounting: { createPaymentVoucher, invoiceForVoucherApplication } },
    });
    try {
      const res = await accountingApi.createPaymentVoucher({
        companyId: 'comp-1', voucherNumber: 'PV-001', date: '2026-06-01',
        supplierId: 'sup-1', invoiceId: 'pinv-1',
        amount: 250, amountApplied: 250, exchangeRate: 1,
        paymentMethod: 'cash', status: 'posted',
      } as never, 'user-1');
      expect(res.success, res.error || '').toBe(true);
      expect(invoiceForVoucherApplication).toHaveBeenCalledWith({ id: 'pinv-1', kind: 'purchase' });
      const sent = (createPaymentVoucher.mock.calls[0][0] as { voucher: Record<string, unknown> }).voucher;
      const je = sent.je as { entries: Array<{ accountId: string; debit: number; credit: number }>; reference: string };
      expect(je.reference).toBe('PV-001');
      expect(je.entries[0]).toEqual(expect.objectContaining({ accountId: 'acc-creditors', debit: 250, credit: 0 }));
      expect(je.entries[1]).toEqual(expect.objectContaining({ accountId: 'acc-cash', debit: 0, credit: 250 }));
      expect(sent.invoiceAllocation).toEqual({ invoiceId: 'pinv-1', amountApplied: 250, invoiceBaseApplied: 500 });
      const fx = sent.fxJe as { reference: string; entries: Array<{ accountId: string; debit: number; credit: number }> };
      expect(fx.reference).toBe('PV-001-FX');
      expect(fx.entries[0]).toEqual(expect.objectContaining({ accountId: 'acc-creditors', debit: 250 }));
      expect(fx.entries[1]).toEqual(expect.objectContaining({ accountId: 'acc-fx', credit: 250 }));
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-68: insufficient cash-box balance refuses BEFORE the RPC when negative cashbox is not allowed', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (/FROM cash_boxes/.test(sql)) return { success: true, rows: [{ account_id: 'acc-cash' }] };
      if (/SUM\(je\.debit - je\.credit\)/.test(sql)) return { success: true, rows: [{ balance: 10 }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const createPaymentVoucher = vi.fn(async () => ({ success: true, rows: [{ id: 'x' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { createPaymentVoucher } },
    });
    try {
      const res = await accountingApi.createPaymentVoucher({
        companyId: 'comp-1', voucherNumber: 'PV-002', date: '2026-06-01',
        supplierId: 'sup-1', cashBoxId: 'box-1',
        amount: 250, amountApplied: 0, exchangeRate: 1,
        paymentMethod: 'cash', status: 'posted',
      } as never, 'user-1');
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/رصيد الخزينة لا يكفي للصرف/);
      expect(createPaymentVoucher).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('createReceiptVoucher: accepts voucher with no invoice and amountApplied=0 (on-account payment)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: '00000000-0000-0000-0000-000000000001',
      voucherNumber: 'RV-NO-INV',
      date: '2026-06-29',
      customerId: '00000000-0000-0000-0000-000000000010',
      customerName: 'Cust',
      amount: 50000,
      amountApplied: 0,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');
    expect(res.success).toBe(true);
  });

  it('createReceiptVoucher: still rejects when no invoice and amountApplied > 0', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: '00000000-0000-0000-0000-000000000001',
      voucherNumber: 'RV-NO-INV-APP',
      date: '2026-06-29',
      customerId: '00000000-0000-0000-0000-000000000010',
      customerName: 'Cust',
      amount: 50000,
      amountApplied: 50000,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/requires an invoice/i);
  });

  it('createReceiptVoucher: still rejects when amountApplied > amount', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: '00000000-0000-0000-0000-000000000001',
      voucherNumber: 'RV-OVER',
      date: '2026-06-29',
      customerId: '00000000-0000-0000-0000-000000000010',
      customerName: 'Cust',
      invoiceId: 'inv-1',
      amount: 50000,
      amountApplied: 60000,
      paymentMethod: 'cash',
      status: 'draft',
    } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/exceed/i);
  });
});

describe('accountingApi.createAccount — FK safety for created_by/updated_by', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const VALID_UUID = '11111111-2222-3333-4444-555555555555';

  /**
   * The INSERT now lives on the adapter (typed RPC on the desktop, the same
   * statement on PGlite), so the FK-safety property is asserted where it is
   * decided: the `createdBy` handed to the adapter. Desktop goes further —
   * the main process stamps BOTH audit columns from the session and ignores
   * this value entirely.
   */
  function captureCreateAccount() {
    const seen: { payload: Record<string, unknown> | null } = { payload: null };
    const adapter = {
      ...makeMockAdapter(async () => ({ success: true })),
      createAccount: vi.fn(async (data: Record<string, unknown>) => {
        seen.payload = data;
        return { success: true, id: 'new-account-id' };
      }),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return seen;
  }

  const ACCOUNT = {
    companyId: '00000000-0000-0000-0000-000000000001',
    code: '11103',
    nameAr: 'محفظة جييب',
    nameEn: '',
    parentId: 'parent-uuid',
    type: 'asset',
    nature: 'debit',
    isGroup: false,
    balance: 0,
    isActive: true,
  } as never;

  it('passes a valid UUID userId as the creating user', async () => {
    const seen = captureCreateAccount();

    const res = await accountingApi.createAccount(ACCOUNT, VALID_UUID);
    expect(res.success).toBe(true);
    expect(res.id).toBe('new-account-id');
    expect(seen.payload?.createdBy).toBe(VALID_UUID);
  });

  it('replaces empty-string userId with NULL (avoids PG uuid parse error)', async () => {
    const seen = captureCreateAccount();

    const res = await accountingApi.createAccount(ACCOUNT, '');  // Empty userId should NOT cause FK failure
    expect(res.success).toBe(true);
    expect(seen.payload?.createdBy).toBeNull();
  });

  it('replaces malformed UUID userId with NULL', async () => {
    const seen = captureCreateAccount();

    const res = await accountingApi.createAccount(ACCOUNT, 'not-a-valid-uuid');
    expect(res.success).toBe(true);
    expect(seen.payload?.createdBy).toBeNull();
  });

  it('forwards is_active instead of letting the column default win', async () => {
    // The 9-column channel dropped this and created the account enabled.
    const seen = captureCreateAccount();

    const res = await accountingApi.createAccount({ ...(ACCOUNT as object), isActive: false } as never, VALID_UUID);
    expect(res.success).toBe(true);
    expect(seen.payload?.isActive).toBe(false);
  });

  it('does not compose the INSERT in the renderer any more', async () => {
    const seen = captureCreateAccount();
    await accountingApi.createAccount(ACCOUNT, VALID_UUID);
    expect(seen.payload).not.toBeNull();
  });

  it('updateAccount also normalizes userId (cast ::uuid + null fallback)', async () => {
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return { success: true };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await accountingApi.updateAccount(
      'acc-uuid',
      '00000000-0000-0000-0000-000000000001',
      '',
      { nameAr: 'حساب محدث' },
    );
    // P1: dynamic-SET — only the provided column is SET (plus audit cols);
    // omitted columns (code/type/…) are never nulled.
    expect(capturedSql).toMatch(/name_ar = \$1/);
    expect(capturedSql).not.toMatch(/code = \$/);
    expect(capturedSql).not.toMatch(/type = \$/);
    expect(capturedSql).toMatch(/updated_by = \$\d+::uuid/);
    expect(capturedParams).toContain(null); // userIdOrNull
    expect(capturedParams).toContain('حساب محدث');
  });

  it('updateAccount rejects empty updates instead of writing NULLs everywhere', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await accountingApi.updateAccount(
      'acc-uuid',
      '00000000-0000-0000-0000-000000000001',
      '',
      {},
    );
    expect(res.success).toBe(false);
  });
});

describe('accountingApi.postVoucher — raw pg date normalization (v0.4.5 regression)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes the raw DATE-column Date object before building the JE statement', async () => {
    // node-postgres parses DATE columns as new Date('YYYY-MM-DD') = UTC
    // midnight. String(v.date) used to yield "Tue Aug 25 2026 03:00:00
    // GMT+0300 (...)" which PG rejects with "invalid input syntax for type
    // timestamp with time zone" when the JE is inserted.
    const captured: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (/FROM\s+receipt_vouchers/.test(sql)) {
        return {
          success: true,
          rows: [
            {
              id: 'rv-1',
              company_id: 'c1',
              voucher_number: 'RV-001',
              date: new Date('2026-08-25'),
              amount: 500,
              status: 'draft',
              payment_method: 'cash',
              customer_id: 'cust-1',
            },
          ],
        };
      }
      if (/FROM\s+default_accounts/.test(sql)) {
        // resolvePostingAccounts → getDefaultAccountId lookups
        return { success: true, rows: [{ account_id: 'acc-default' }] };
      }
      captured.push({ sql, params });
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postVoucher('rv-1', 'c1', 'receipt', '');
    expect(res.success).toBe(true);
    const je = captured.find((q) => q.sql.includes('INSERT INTO transactions'));
    expect(je).toBeTruthy();
    // The date param must be a strict YYYY-MM-DD string — never a locale Date
    expect(je?.params?.[1]).toBe('2026-08-25');
  });
});

describe('accountingApi.getAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('coerces numeric-looking account codes back to strings (startsWith regression)', async () => {
    // PG returns codes as varchar strings, but snakeToCamel auto-converts
    // purely numeric strings to numbers — which crashes code.startsWith()
    // in the chart of accounts UI. The API must hand back strings.
    const adapter = {
      getAccounts: vi.fn(async () => ({
        success: true,
        data: [
          { id: 'a1', company_id: 'c1', code: '1', name_ar: 'الأصول', name_en: 'Assets', type: 'asset', nature: 'debit', balance: '0', is_group: true, parent_id: null, is_active: true },
          { id: 'a2', company_id: 'c1', code: '11101', name_ar: 'الصندوق', name_en: 'Cash', type: 'asset', nature: 'debit', balance: '1500.00', is_group: false, parent_id: 'a1', is_active: true },
        ],
      })),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.getAccounts('c1');

    expect(res.success).toBe(true);
    const root = res.data?.[0];
    expect(typeof root?.code).toBe('string');
    expect(root?.code).toBe('1');
    const child = root?.children?.[0];
    expect(typeof child?.code).toBe('string');
    expect(child?.code).toBe('11101');
    expect(typeof child?.code === 'string' && child.code.startsWith('1')).toBe(true);
  });

  it('financial balance comes from running_balance (opening + movement), not the legacy column', async () => {
    // running_balance = SUM of ALL posted JEs (opening included); the legacy
    // `balance` column only carries the opening stamp — using it would hide
    // all JE movement and double-count openings elsewhere.
    const adapter = {
      getAccounts: vi.fn(async () => ({
        success: true,
        data: [
          { id: 'a1', company_id: 'c1', code: '1', name_ar: 'الأصول', name_en: 'Assets', type: 'asset', nature: 'debit', balance: '0', is_group: true, parent_id: null, is_active: true, running_balance: '0' },
          // legacy balance column says 1500 (opening only) but JEs total 8200
          { id: 'a2', company_id: 'c1', code: '11101', name_ar: 'الصندوق', name_en: 'Cash', type: 'asset', nature: 'debit', balance: '1500.00', is_group: false, parent_id: 'a1', is_active: true, running_balance: '8200.00' },
        ],
      })),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.getAccounts('c1');
    expect(res.success).toBe(true);
    const child = res.data?.[0]?.children?.[0];
    expect(Number(child?.balance)).toBe(8200);
  });

  it('falls back to the legacy balance column when running_balance is absent', async () => {
    const adapter = {
      getAccounts: vi.fn(async () => ({
        success: true,
        data: [
          { id: 'a1', company_id: 'c1', code: '1', name_ar: 'الأصول', name_en: 'Assets', type: 'asset', nature: 'debit', balance: '0', is_group: true, parent_id: null, is_active: true },
          { id: 'a2', company_id: 'c1', code: '11101', name_ar: 'الصندوق', name_en: 'Cash', type: 'asset', nature: 'debit', balance: '1500.00', is_group: false, parent_id: 'a1', is_active: true },
        ],
      })),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.getAccounts('c1');
    const child = res.data?.[0]?.children?.[0];
    expect(Number(child?.balance)).toBe(1500);
  });
});

describe('accountingApi.getAccountLedger — opening balance integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const ACCOUNT_ID = '11111111-1111-1111-1111-111111111111';
  const COMPANY_ID = '22222222-2222-2222-2222-222222222222';

  function makeLedgerAdapter(rows: unknown[]) {
    return {
      query: vi.fn(async () => ({ success: true, rows })),
      transaction: vi.fn(async () => ({ success: true, results: [] })),
      getLedger: vi.fn(async () => ({ success: true, rows })),
    };
  }

  it('without startDate: plain movement rows only — no duplicate opening row', async () => {
    const adapter = makeLedgerAdapter([
      { id: 'tx-1', date: '2026-01-05', reference: 'OPENING', description: 'رصيد افتتاحي', debit: 5000, credit: 0 },
      { id: 'tx-2', date: '2026-08-05', reference: 'INV-1', description: 'فاتورة', debit: 1200, credit: 0 },
    ]);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.getAccountLedger(ACCOUNT_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    const rows = res.data!;
    // no separate opening row — the OPENING JE itself is a movement row
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe('tx-1');
    expect(rows[0].balance).toBe(5000);
    expect(rows[1].balance).toBe(6200);
    // One channel, fixed slots: the absent window travels as explicit nulls,
    // and the SQL decides (not the renderer) that there is no opening row.
    expect(adapter.getLedger).toHaveBeenCalledTimes(1);
    expect((adapter.getLedger.mock.calls as unknown[][])[0]?.[0]).toEqual({
      accountId: ACCOUNT_ID,
      companyId: COMPANY_ID,
      startDate: null,
      endDate: null,
    });
  });

  it('with startDate: the same channel carries the window, with no extra statement', async () => {
    const adapter = makeLedgerAdapter([]);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await accountingApi.getAccountLedger(ACCOUNT_ID, COMPANY_ID, '2026-08-01', '2026-08-31');
    // The old implementation built three different SQL shapes here and
    // renumbered the `prior` CTE's parameters by hand. One channel, one call.
    expect(adapter.getLedger).toHaveBeenCalledTimes(1);
    expect(adapter.query).not.toHaveBeenCalled();
    expect((adapter.getLedger.mock.calls as unknown[][])[0]?.[0]).toEqual({
      accountId: ACCOUNT_ID,
      companyId: COMPANY_ID,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
    });
  });

  it('maps the opening row first and runs the balance from it', async () => {
    const adapter = makeLedgerAdapter([
      { id: 'OPENING', date: null, reference: null, description: 'رصيد افتتاحي', debit: 0, credit: 0, opening: 5000, sort_type: 0 },
      { id: 'tx-1', date: '2026-08-05', reference: 'INV-1', description: 'فاتورة', debit: 1200, credit: 0, opening: null, sort_type: 1 },
      { id: 'tx-2', date: '2026-08-20', reference: 'RV-1', description: 'سند قبض', debit: 0, credit: 700, opening: null, sort_type: 1 },
    ]);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.getAccountLedger(ACCOUNT_ID, COMPANY_ID, '2026-08-01');
    expect(res.success).toBe(true);
    const rows = res.data!;
    expect(rows).toHaveLength(3);
    // opening row: id OPENING, balance = prior sum (5000)
    expect(rows[0].id).toBe('OPENING');
    expect(rows[0].balance).toBe(5000);
    // movements run from the opening balance: 5000+1200=6200, then 6200-700=5500
    expect(rows[1].balance).toBe(6200);
    expect(rows[2].balance).toBe(5500);
    // closing balance = opening + movement (FULL balance)
    expect(rows[rows.length - 1].balance).toBe(5500);
  });
});

describe('accountingApi.createTransaction — draft/posted routing (Phase 0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseData = {
    companyId: 'comp-1',
    date: '2026-09-01',
    reference: 'JV-1',
    description: 'test',
    totalAmount: 1000,
    entries: [
      { accountId: 'acc-1', debit: 1000, credit: 0 },
      { accountId: 'acc-2', debit: 0, credit: 1000 },
    ],
  };

  it('creates DRAFTs through the adapter (inert until posted) and returns its id', async () => {
    const createTransaction = vi.fn(async () => ({ success: true, id: 'draft-1' }));
    const adapter = { query: vi.fn(), transaction: vi.fn(), createTransaction };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createTransaction({ ...baseData, status: 'draft' } as never, 'user-1');
    expect(res.success).toBe(true);
    expect(res.id).toBe('draft-1');
    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect((createTransaction.mock.calls as unknown[][])[0]?.[0] as Record<string, unknown>).toMatchObject({ status: 'draft', companyId: 'comp-1' });
  });

  it('Phase-62: creates the draft through the typed RPC on desktop (adapter untouched)', async () => {
    const adapterCreate = vi.fn(async () => ({ success: true, id: 'adapter-id' }));
    vi.mocked(getDbAdapter).mockResolvedValue({ query: vi.fn(), transaction: vi.fn(), createTransaction: adapterCreate } as never);
    const rpcCreate = vi.fn(async () => ({ success: true, rows: [{ transaction_id: 'tx-rpc-1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { createTransaction: rpcCreate } },
    });
    try {
      const res = await accountingApi.createTransaction({ ...baseData, status: 'draft' } as never, 'user-1');
      expect(res.success).toBe(true);
      expect(res.id).toBe('tx-rpc-1');
      expect(rpcCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ status: 'draft', companyId: 'comp-1', reference: 'JV-1' }),
      });
      expect(adapterCreate).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('REFUSES status: posted on the generic create path (Phase 2 #5)', async () => {
    const createTransaction = vi.fn(async () => ({ success: true, id: 'draft-1' }));
    const adapter = { query: vi.fn(), transaction: vi.fn(), createTransaction };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createTransaction({ ...baseData, status: 'posted' } as never, 'user-1');
    expect(res.success).toBe(false);
    // The message must name the sanctioned path — a bare refusal strands callers.
    expect(String(res.error)).toMatch(/draft/i);
    expect(String(res.error)).toMatch(/createAndPostTransaction/);
    // Nothing may reach the database (service delegation is structurally
    // impossible since Phase 102 — the dead write methods were deleted).
    expect(createTransaction).not.toHaveBeenCalled();
  });

  it('rejects any non-draft status (cancelled included) on create', async () => {
    const createTransaction = vi.fn(async () => ({ success: true, id: 'draft-1' }));
    vi.mocked(getDbAdapter).mockResolvedValue({ query: vi.fn(), transaction: vi.fn(), createTransaction } as never);
    const res = await accountingApi.createTransaction({ ...baseData, status: 'cancelled' } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(createTransaction).not.toHaveBeenCalled();
  });
});

/**
 * The one sanctioned "create and post" flow (Phase 2 #5). It composes the
 * draft insert with the dedicated posting transition so the row lock, the
 * period gates and the session audit id can never be bypassed by a payload.
 */
describe('accountingApi.createAndPostTransaction', () => {
  // postTransaction validates its id through the zod uuid schema, so the
  // composition test must use real UUIDs — fake ids fail before any SQL runs.
  const CAP = '00000000-0000-4000-8000-0000000000a7';
  const CAR = '00000000-0000-4000-8000-0000000000a8';
  const CO_UUID = '00000000-0000-4000-8000-0000000000a1';
  const baseData = {
    companyId: 'comp-1',
    date: '2026-09-01',
    reference: 'JV-1',
    description: 'test',
    totalAmount: 1000,
    entries: [
      { accountId: 'acc-1', debit: 1000, credit: 0 },
      { accountId: 'acc-2', debit: 0, credit: 1000 },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Hermetic: an earlier describe in this file flips isElectronPg to true and
    // installs a window.electronDB stub, and clearAllMocks does NOT restore
    // implementations. This suite exercises the non-Electron composition.
    vi.mocked(isElectronPg).mockReturnValue(false);
    (window as unknown as { electronDB?: unknown }).electronDB = undefined;
  });

  it('creates a DRAFT first, then posts it, and returns the same id', async () => {
    const order: string[] = [];
    const createTransaction = vi.fn(async () => { order.push('create-draft'); return { success: true, id: CAP }; });
    const adapter = {
      query: vi.fn(async (sql: string) => {
        order.push(sql.trim().split(/\s+/)[0]);
        // postTransaction needs the stored header AND the stored line sums
        if (/^SELECT t\.status/i.test(sql.trim())) {
          return { success: true, rows: [{ status: 'draft', dr: 1000, cr: 1000, n: 2, date: '2026-09-01' }] };
        }
        // The posting UPDATE is verified by rows.length (FIN-0: no rowCount in
        // the DbAdapter), so it must return the flipped row.
        if (/^UPDATE transactions/i.test(sql.trim())) {
          return { success: true, rows: [{ id: CAP }] };
        }
        if (/^SELECT status/i.test(sql.trim())) return { success: true, rows: [{ status: 'draft' }] };
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(),
      createTransaction,
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createAndPostTransaction({ ...baseData, status: 'draft', companyId: CO_UUID } as never, 'user-1');
    expect(res).toEqual({ success: true, id: CAP });
    // The draft is written with status 'draft' — never 'posted'.
    expect((createTransaction.mock.calls as unknown[][])[0]?.[0] as Record<string, unknown>).toMatchObject({ status: 'draft' });
    expect(order[0]).toBe('create-draft');
    expect(order).toContain('UPDATE');
  });

  it('does NOT post when the draft insert fails', async () => {
    const createTransaction = vi.fn(async () => ({ success: false, error: 'insert failed' }));
    const adapter = { query: vi.fn(), transaction: vi.fn(), createTransaction };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createAndPostTransaction({ ...baseData, companyId: CO_UUID } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(adapter.query, 'a failed draft must not be followed by a post attempt').not.toHaveBeenCalled();
  });

  it('keeps the draft when posting is refused (reviewable, never silently deleted)', async () => {
    const createTransaction = vi.fn(async () => ({ success: true, id: CAR }));
    const adapter = {
      query: vi.fn(async (sql: string) => {
        if (/^SELECT t\.status/i.test(sql.trim())) {
          return { success: true, rows: [{ status: 'draft', dr: 1000, cr: 1000, n: 2, date: '2026-09-01' }] };
        }
        if (/^SELECT status/i.test(sql.trim())) return { success: true, rows: [{ status: 'draft' }] };
        // the posting UPDATE reports zero affected rows (already posted / race)
        if (/^UPDATE transactions/i.test(sql.trim())) return { success: true, rows: [] };
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(),
      createTransaction,
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createAndPostTransaction({ ...baseData, companyId: CO_UUID } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(createTransaction).toHaveBeenCalledTimes(1);
    const deleteCalls = (adapter.query as ReturnType<typeof vi.fn>).mock.calls.filter((c) => /^\s*DELETE\s+FROM/i.test(String(c[0])));
    expect(deleteCalls, 'the draft must survive a failed post').toHaveLength(0);
  });
});

describe('accountingApi.updateTransaction — posted guard + balance check (Phase 0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const TX = '00000000-0000-0000-0000-000000000001';
  const CO = '00000000-0000-0000-0000-000000000001';

  it('rejects editing a POSTED transaction (reversal workflow, never UPDATE)', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.startsWith('SELECT')) return { success: true, rows: [{ status: 'posted' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateTransaction(TX, CO, 'user-1', { description: 'x' } as never);
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/عكسي|مرحّل/);
    expect(adapter.query).not.toHaveBeenCalledWith(
      expect.stringMatching(/^UPDATE transactions/),
      expect.anything(),
    );
    expect(adapter.query).not.toHaveBeenCalledWith(
      expect.stringMatching(/^DELETE FROM journal_entries/),
      expect.anything(),
    );
  });

  it('rejects unbalanced replacement lines BEFORE deleting the old ones', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (sql.startsWith('SELECT')) return { success: true, rows: [{ status: 'draft' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateTransaction(TX, CO, 'user-1', {
      entries: [
        { accountId: 'a1', debit: 1000, credit: 0 },
        { accountId: 'a2', debit: 0, credit: 900 },
      ],
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not balanced/i);
    expect(queries.some(q => q.startsWith('DELETE FROM journal_entries'))).toBe(false);
  });

  it('rejects posting through an edit and points at postTransaction (Phase 2 #5)', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.startsWith('SELECT')) return { success: true, rows: [{ status: 'draft' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateTransaction(TX, CO, 'user-1', { status: 'posted' } as never);
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/postTransaction/);
    // A refused posting must not touch the header or the lines.
    expect(adapter.query).not.toHaveBeenCalledWith(expect.stringMatching(/^UPDATE transactions/), expect.anything());
    expect(adapter.query).not.toHaveBeenCalledWith(expect.stringMatching(/^DELETE FROM journal_entries/), expect.anything());
  });

  it('allows balanced draft edits with a dynamic header (no NULL wipe)', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      queries.push({ sql, params });
      if (sql.startsWith('SELECT')) return { success: true, rows: [{ status: 'draft' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updateTransaction(TX, CO, 'user-1', {
      description: 'new desc',
      entries: [
        { accountId: 'a1', debit: 500, credit: 0 },
        { accountId: 'a2', debit: 0, credit: 500 },
      ],
    } as never);
    expect(res.success).toBe(true);
    const header = queries.find(q => q.sql.startsWith('UPDATE transactions'))!;
    // partial update: description is set, date is NOT (no NULL wipe)
    expect(header.sql).toMatch(/description = \$/);
    expect(header.sql).not.toMatch(/date = \$/);
    // still scoped to drafts
    expect(header.sql).toMatch(/AND status = 'draft'/);
  });

  it('Phase-63: desktop path reads status via getTransactionById RPC and writes atomically via updateTransaction RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getTransactionById = vi.fn(async () => ({
      success: true,
      rows: [{ transaction: { id: TX, status: 'draft' }, entries: [] }],
    }));
    const updateTransaction = vi.fn(async () => ({ success: true, rows: [{ status: 'draft', updated: 1 }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { getTransactionById, updateTransaction } },
    });
    try {
      const res = await accountingApi.updateTransaction(TX, CO, 'user-1', {
        description: 'new desc',
        entries: [
          { accountId: 'a1', debit: 500, credit: 0 },
          { accountId: 'a2', debit: 0, credit: 500 },
        ],
      } as never);
      expect(res.success).toBe(true);
      expect(getTransactionById).toHaveBeenCalledWith({ id: TX });
      expect(updateTransaction).toHaveBeenCalledWith({
        id: TX,
        data: expect.objectContaining({
          description: 'new desc',
          entries: expect.arrayContaining([
            expect.objectContaining({ accountId: 'a1', debit: 500, credit: 0, memo: null }),
          ]),
        }),
      });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-63: posted status from the RPC read refuses before the update RPC is called', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getTransactionById = vi.fn(async () => ({
      success: true,
      rows: [{ transaction: { id: TX, status: 'posted' }, entries: [] }],
    }));
    const updateTransaction = vi.fn(async () => ({ success: true, rows: [{ status: 'posted', updated: 0 }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { getTransactionById, updateTransaction } },
    });
    try {
      const res = await accountingApi.updateTransaction(TX, CO, 'user-1', { description: 'x' } as never);
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/عكسي|مرحّل/);
      expect(updateTransaction).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('accountingApi.getTransactions — owned/includeDeleted RPC (Phase-66)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const CO = '00000000-0000-0000-0000-000000000001';
  const USER = '00000000-0000-0000-0000-000000000002';

  it('desktop path reads the owned list via ONE getTransactionsOwned RPC call', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getTransactionsOwned = vi.fn(async () => ({
      success: true,
      rows: [{ id: 't1', company_id: CO, status: 'draft' }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { getTransactionsOwned } },
    });
    try {
      const res = await accountingApi.getTransactions(CO, USER, { includeDeleted: true });
      expect(res.success).toBe(true);
      expect(getTransactionsOwned).toHaveBeenCalledTimes(1);
      expect(getTransactionsOwned).toHaveBeenCalledWith({ ownedByUserId: USER, includeDeleted: true });
      expect(adapter.query).not.toHaveBeenCalled();
      expect(res.data?.[0]?.id).toBe('t1');
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('includeDeleted-only call passes a null owner and propagates RPC failure', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getTransactionsOwned = vi.fn(async () => ({ success: false, error: 'boom' }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { getTransactionsOwned } },
    });
    try {
      const res = await accountingApi.getTransactions(CO, undefined, { includeDeleted: true });
      expect(res.success).toBe(false);
      expect(res.error).toBe('boom');
      expect(getTransactionsOwned).toHaveBeenCalledWith({ ownedByUserId: null, includeDeleted: true });
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('accountingApi.postTransaction — draft-only + balance gate (Phase 0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const TX = '00000000-0000-0000-0000-000000000001';
  const CO = '00000000-0000-0000-0000-000000000001';

  it('routes Electron posting through typed RPC with only the transaction id', async () => {
    const postTransaction = vi.fn().mockResolvedValue({ success: true, rows: [{ id: TX }] });
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { postTransaction } },
    });
    try {
      const res = await accountingApi.postTransaction(TX, CO, 'user-1');
      expect(res).toEqual({ success: true, error: undefined });
      expect(postTransaction).toHaveBeenCalledWith({ id: TX });
      expect(getDbAdapter).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-58: updateAccount writes through the typed RPC on desktop', async () => {
    const updateAccount = vi.fn().mockResolvedValue({ success: true, rows: [] });
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { updateAccount } },
    });
    try {
      const res = await accountingApi.updateAccount(TX, CO, 'user-1', { isActive: false });
      expect(res.success).toBe(true);
      expect(updateAccount).toHaveBeenCalledWith({ id: TX, data: { isActive: false } });
      expect(getDbAdapter).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-58: deleteAccount surfaces child/JE guards from the single-statement RPC', async () => {
    vi.mocked(isElectronPg).mockReturnValue(true);
    const deleteAccount = vi.fn()
      .mockResolvedValueOnce({ success: true, rows: [{ child_count: 2, je_count: 0, exists_flag: true, deleted_count: 0 }] })
      .mockResolvedValueOnce({ success: true, rows: [{ child_count: 0, je_count: 3, exists_flag: true, deleted_count: 0 }] })
      .mockResolvedValueOnce({ success: true, rows: [{ child_count: 0, je_count: 0, exists_flag: true, deleted_count: 1 }] });
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { deleteAccount } },
    });
    try {
      const blockedChildren = await accountingApi.deleteAccount(TX, CO);
      expect(blockedChildren.success).toBe(false);
      expect(blockedChildren.error).toContain('حساب فرعي');
      const blockedJe = await accountingApi.deleteAccount(TX, CO);
      expect(blockedJe.success).toBe(false);
      expect(blockedJe.error).toContain('قيود يومية');
      const ok = await accountingApi.deleteAccount(TX, CO);
      expect(ok.success).toBe(true);
      expect(deleteAccount).toHaveBeenCalledTimes(3);
      expect(getDbAdapter).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('rejects posting an already-POSTED transaction (no silent re-post)', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (/FROM transactions t WHERE/.test(sql)) {
        return { success: true, rows: [{ status: 'posted', dr: 100, cr: 100, n: 2 }] };
      }
      return { success: true, rows: [{ id: TX }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postTransaction(TX, CO, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not in draft/i);
    expect(queries.some(q => q.startsWith('UPDATE transactions'))).toBe(false);
  });

  it('rejects posting an unbalanced draft', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (/FROM transactions t WHERE/.test(sql)) {
        return { success: true, rows: [{ status: 'draft', date: '2026-01-01', dr: 1000, cr: 900, n: 2 }] };
      }
      if (/FROM tax_periods|FROM accounting_periods/.test(sql)) {
        return { success: true, rows: [] };
      }
      return { success: true, rows: [{ id: TX }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postTransaction(TX, CO, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/unbalanced/i);
  });

  it('posts a balanced draft with a verifiable flip', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (/FROM transactions t WHERE/.test(sql)) {
        return { success: true, rows: [{ status: 'draft', date: '2026-01-01', dr: 1000, cr: 1000, n: 2 }] };
      }
      if (/FROM tax_periods|FROM accounting_periods/.test(sql)) {
        return { success: true, rows: [] };
      }
      return { success: true, rows: [{ id: TX }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postTransaction(TX, CO, 'user-1');
    expect(res.success).toBe(true);
    const flip = queries.find(q => q.startsWith('UPDATE transactions'))!;
    expect(flip).toMatch(/AND status = 'draft'/);
    expect(flip).toMatch(/RETURNING id/);
  });

  it('normalizes a Date-valued transaction date before period checks', async () => {
    const periodDates: string[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (/FROM transactions t WHERE/.test(sql)) {
        return { success: true, rows: [{ status: 'draft', date: new Date(2026, 0, 1), dr: 1000, cr: 1000, n: 2 }] };
      }
      if (/FROM tax_periods|FROM accounting_periods/.test(sql)) {
        periodDates.push(String((params as unknown[])[1]));
        return { success: true, rows: [] };
      }
      return { success: true, rows: [{ id: TX }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postTransaction(TX, CO, 'user-1');
    expect(res.success).toBe(true);
    expect(periodDates).toEqual(['2026-01-01', '2026-01-01']);
  });
});

describe('accountingApi.postVoucher — linked-invoice application (Phase 0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function voucherAdapter(voucherRow: Record<string, unknown>, invoiceRow: Record<string, unknown> | null, captured: Array<{ sql: string; params?: unknown[] }>) {
    return makeMockAdapter(async (sql, params) => {
      if (/FROM\s+receipt_vouchers/.test(sql) || /FROM\s+payment_vouchers/.test(sql)) {
        return { success: true, rows: [voucherRow] };
      }
      if (/FROM\s+default_accounts/.test(sql)) {
        return { success: true, rows: [{ account_id: 'acc-default' }] };
      }
      if (/FROM\s+sales_invoices/.test(sql) || /FROM\s+purchase_invoices/.test(sql)) {
        return { success: true, rows: invoiceRow ? [invoiceRow] : [] };
      }
      captured.push({ sql, params });
      return { success: true, rows: [] };
    });
  }

  const draftVoucher = {
    id: 'rv-1', company_id: 'c1', voucher_number: 'RV-001',
    date: '2026-09-01', amount: 500, status: 'draft', payment_method: 'cash',
    customer_id: 'cust-1', cash_box_id: null, invoice_id: 'inv-1',
    amount_applied: 250, base_currency_applied: 250,
  };

  it('bumps the linked invoice paid_amount/status when posting a draft', async () => {
    const captured: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = voucherAdapter(draftVoucher, { total_amount: 1000, paid_amount: 200, status: 'posted' }, captured);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postVoucher('rv-1', 'c1', 'receipt', '');
    expect(res.success).toBe(true);
    const app = captured.find(q => q.sql.includes('UPDATE sales_invoices'))!;
    expect(app).toBeDefined();
    expect(app.params?.[0]).toBe(250);
    expect(app.params?.[1]).toBe(250);
    expect(app.sql).toMatch(/partially_paid/);
  });

  it('rejects posting when the applied amount exceeds the outstanding', async () => {
    const captured: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = voucherAdapter(draftVoucher, { total_amount: 1000, paid_amount: 900, status: 'partially_paid' }, captured);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postVoucher('rv-1', 'c1', 'receipt', '');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/exceeds the invoice outstanding/i);
    expect(captured.some(q => q.sql.includes('UPDATE sales_invoices'))).toBe(false);
  });

  it('Phase-61: desktop path reads voucher + linked invoice through typed RPCs', async () => {
    const RV = '11111111-1111-4111-8111-111111111111';
    const INV = '22222222-2222-4222-8222-222222222222';
    const voucherRow = { ...draftVoucher, id: RV, invoice_id: INV, customer_id: '33333333-3333-4333-8333-333333333333' };
    const captured: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = voucherAdapter(voucherRow, { total_amount: 1000, paid_amount: 200, status: 'posted' }, captured);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const voucherById = vi.fn(async () => ({ success: true, rows: [voucherRow] }));
    const invoiceForVoucherApplication = vi.fn(async () => ({
      success: true,
      rows: [{ total_amount: 1000, paid_amount: 200, status: 'posted', exchange_rate: 0, base_currency_amount: 0 }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: {
        accounting: { voucherById, invoiceForVoucherApplication },
        // Posting-account resolution takes the RPC branch in this mode.
        core: {
          getDefaultAccountId: vi.fn(async () => ({ success: true, rows: [{ account_id: 'acc-default' }] })),
          findAccountByCode: vi.fn(async () => ({ success: true, rows: [{ id: 'acc-default' }] })),
        },
      },
    });
    try {
      const res = await accountingApi.postVoucher(RV, 'c1', 'receipt', '');
      expect(res.success, res.success ? '' : (res as { error?: string }).error).toBe(true);
      expect(voucherById).toHaveBeenCalledWith({ id: RV, type: 'receipt' });
      expect(invoiceForVoucherApplication).toHaveBeenCalledWith({ id: INV, kind: 'sales' });
      const readCalls = vi.mocked(adapter.query).mock.calls.map((c) => String(c[0]));
      expect(readCalls.some((sql) => sql.includes('FROM receipt_vouchers'))).toBe(false);
      expect(readCalls.some((sql) => sql.includes('FROM sales_invoices'))).toBe(false);
      expect(captured.some((q) => q.sql.includes('UPDATE sales_invoices'))).toBe(true);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('accountingApi.updatePaymentVoucher — posted guard + date placeholder (Phase 0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const PV = '00000000-0000-0000-0000-000000000001';
  const CO = '00000000-0000-0000-0000-000000000001';

  it('rejects amount changes on a posted voucher (reversal workflow)', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{ status: 'posted', amount_applied: 0, base_currency_applied: 0, invoice_id: null }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updatePaymentVoucher(PV, CO, 'user-1', { amount: 999 } as never);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/posted voucher/i);
  });

  it('parameterizes the date (no row-number literal in SQL)', async () => {
    const queries: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      queries.push(sql);
      if (sql.startsWith('SELECT')) {
        return { success: true, rows: [{ status: 'draft', amount_applied: 0, base_currency_applied: 0, invoice_id: null }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.updatePaymentVoucher(PV, CO, 'user-1', { date: '2026-09-02' } as never);
    expect(res.success).toBe(true);
    const upd = queries.find(q => q.startsWith('UPDATE payment_vouchers'))!;
    expect(upd).toMatch(/date = \$\d+::date/);
    expect(upd).not.toMatch(/date = \d+::date/);
  });

  it('Phase-59: routes current+update through typed RPCs on desktop (no adapter query)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const paymentVoucherCurrent = vi.fn(async () => ({
      success: true,
      rows: [{ status: 'draft', amount_applied: 0, base_currency_applied: 0, invoice_id: null }],
    }));
    const updatePaymentVoucher = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { paymentVoucherCurrent, updatePaymentVoucher } },
    });
    try {
      const res = await accountingApi.updatePaymentVoucher(PV, CO, 'user-1', { notes: 'تصحيح' } as never);
      expect(res.success).toBe(true);
      expect(paymentVoucherCurrent).toHaveBeenCalledWith({ id: PV });
      expect(updatePaymentVoucher).toHaveBeenCalledWith({ id: PV, data: { notes: 'تصحيح' } });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-59: posted guard still fires from the RPC current row (update RPC untouched)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const paymentVoucherCurrent = vi.fn(async () => ({
      success: true,
      rows: [{ status: 'posted', amount_applied: 0, base_currency_applied: 0, invoice_id: null }],
    }));
    const updatePaymentVoucher = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { paymentVoucherCurrent, updatePaymentVoucher } },
    });
    try {
      const res = await accountingApi.updatePaymentVoucher(PV, CO, 'user-1', { amount: 999 } as never);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/posted voucher/i);
      expect(updatePaymentVoucher).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('Phase 2 (IAS 21) — base-currency posting + realized FX', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Invoice USD 1000 @ 1500 (base 1,500,000), paid 0.
  const usdInvoice = { total_amount: 1000, paid_amount: 0, status: 'posted', currency_code: 'USD', exchange_rate: 1500, base_currency_amount: 1500000 };

  function fxAdapter(invoiceRow: Record<string, unknown>) {
    const tx: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (/FROM sales_invoices WHERE/.test(sql) || /FROM purchase_invoices WHERE/.test(sql)) {
          return { success: true, rows: [invoiceRow] };
        }
        if (/FROM default_accounts/.test(sql)) {
          return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
        }
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
        for (const q of queries) tx.push(q);
        return { success: true, results: [] };
      }),
    };
    return { adapter, tx };
  }

  it('receipt JE posts base value, invoice accrues at invoice rate, FX windfall booked', async () => {
    // Voucher USD 500 @ 1600 (base 800,000) against the invoice above:
    // invoice accrues 500×1500 = 750,000; received 800,000 → windfall 50,000.
    const { adapter, tx } = fxAdapter(usdInvoice);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: 'comp-1',
      voucherNumber: 'RV-FX',
      date: '2026-09-01',
      customerId: 'cust-1',
      invoiceId: 'inv-1',
      amount: 500,
      amountApplied: 500,
      currencyCode: 'USD',
      exchangeRate: 1600,
      baseCurrencyAmount: 800000,
      baseCurrencyApplied: 800000,
      paymentMethod: 'cash',
      status: 'posted',
    } as never, 'user-1');
    expect(res.success, res.error || '').toBe(true);

    const jes = tx.filter((q) => q.sql.includes('WITH new_tx'));
    // receipt JE (base 800,000) + FX JE (50,000)
    expect(jes).toHaveLength(2);
    expect(Number(jes[0].params?.[4])).toBe(800000);
    expect(jes[1].params?.[2]).toBe('RV-FX-FX');
    // invoice accrues at ITS rate: base_currency_paid += 750,000
    const app = tx.find((q) => q.sql.includes('UPDATE sales_invoices'))!;
    expect(app.params?.[0]).toBe(500);
    expect(app.params?.[1]).toBe(750000);
    // FX windfall on a receipt: Dr debtors 50,000 / Cr FX 50,000
    const fxFlat = jes[1].params || [];
    const fxLegs = [0, 1].map((i) => ({
      acc: String(fxFlat[8 + i * 4]),
      debit: Number(fxFlat[8 + i * 4 + 1]),
      credit: Number(fxFlat[8 + i * 4 + 2]),
    }));
    expect(fxLegs[0]).toMatchObject({ acc: 'acc-default_debtors', debit: 50000, credit: 0 });
    expect(fxLegs[1]).toMatchObject({ acc: 'acc-default_exchange_difference', debit: 0, credit: 50000 });
  });

  it('create rejects a voucher currency that differs from the invoice', async () => {
    const { adapter, tx } = fxAdapter(usdInvoice);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: 'comp-1',
      voucherNumber: 'RV-MIX',
      date: '2026-09-01',
      customerId: 'cust-1',
      invoiceId: 'inv-1',
      amount: 500,
      amountApplied: 500,
      currencyCode: 'YER',
      exchangeRate: 1,
      baseCurrencyAmount: 500,
      baseCurrencyApplied: 500,
      paymentMethod: 'cash',
      status: 'posted',
    } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/must match the invoice currency/i);
    expect(tx).toHaveLength(0);
  });

  it('create rejects linking above the outstanding (cap at create time)', async () => {
    const { adapter, tx } = fxAdapter({ ...usdInvoice, paid_amount: 900 });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createReceiptVoucher({
      companyId: 'comp-1',
      voucherNumber: 'RV-OVER',
      date: '2026-09-01',
      customerId: 'cust-1',
      invoiceId: 'inv-1',
      amount: 500,
      amountApplied: 500,
      // Same currency as the invoice so the test reaches the outstanding
      // cap (the currency guard fires first by design).
      currencyCode: 'USD',
      exchangeRate: 1500,
      baseCurrencyAmount: 750000,
      baseCurrencyApplied: 750000,
      paymentMethod: 'cash',
      status: 'posted',
    } as never, 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/exceeds the invoice outstanding/i);
    expect(tx).toHaveLength(0);
  });

  // 500 units relieved at the invoice rate (500×1500 = 750,000) but paid
  // 800,000 at the payment rate → 50,000 paid OVER the liability relieved
  // = an FX loss: Dr FX / Cr creditors (mirror of the receipt windfall,
  // where receiving over the receivable is a gain: Dr debtors / Cr FX).
  it('payment FX mirror: paid more than relieved → Dr FX / Cr creditors (loss)', async () => {
    const tx: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        if (/FROM purchase_invoices WHERE/.test(sql)) return { success: true, rows: [usdInvoice] };
        if (/FROM default_accounts/.test(sql)) {
          return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
        }
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
        for (const q of queries) tx.push(q);
        return { success: true, results: [] };
      }),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.createPaymentVoucher({
      companyId: 'comp-1',
      voucherNumber: 'PV-FX',
      date: '2026-09-01',
      supplierId: 'sup-1',
      invoiceId: 'pinv-1',
      amount: 500,
      amountApplied: 500,
      currencyCode: 'USD',
      exchangeRate: 1600,
      baseCurrencyAmount: 800000,
      baseCurrencyApplied: 800000,
      paymentMethod: 'cash',
      status: 'posted',
    } as never, 'user-1');
    expect(res.success, res.error || '').toBe(true);
    const jes = tx.filter((q) => q.sql.includes('WITH new_tx'));
    expect(jes).toHaveLength(2);
    const fxFlat = jes[1].params || [];
    const fxLegs = [0, 1].map((i) => ({
      acc: String(fxFlat[8 + i * 4]),
      debit: Number(fxFlat[8 + i * 4 + 1]),
      credit: Number(fxFlat[8 + i * 4 + 2]),
    }));
    expect(fxLegs[0]).toMatchObject({ acc: 'acc-default_exchange_difference', debit: 50000, credit: 0 });
    expect(fxLegs[1]).toMatchObject({ acc: 'acc-default_creditors', debit: 0, credit: 50000 });
  });
});

describe('Phase 2 (IAS 21) — period-end revaluation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function revalAdapter(salesRows: unknown[], purchRows: unknown[]) {
    const tx: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM currencies')) {
          return {
            success: true,
            rows: [
              { code: 'YER', exchange_rate: 1, is_default: true },
              { code: 'USD', exchange_rate: 1600, is_default: false },
            ],
          };
        }
        if (sql.includes('FROM sales_invoices')) return { success: true, rows: salesRows };
        if (sql.includes('FROM purchase_invoices')) return { success: true, rows: purchRows };
        if (sql.includes('default_accounts')) {
          return { success: true, rows: [{ account_id: 'acc-fx-test' }] };
        }
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
        for (const q of queries) tx.push(q);
        return { success: true, results: [] };
      }),
    };
    return { adapter, tx };
  }

  it('refuses to revalue into a closed fiscal year (Phase 5 gate)', async () => {
    const { adapter, tx } = revalAdapter([], []);
    const base = (adapter.query as ReturnType<typeof vi.fn>).getMockImplementation();
    (adapter.query as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string) => {
      if (sql.includes('FROM accounting_periods')) {
        return {
          success: true,
          rows: [{
            id: 'per-1', company_id: 'comp-1', year: 2025,
            start_date: '2025-01-01', end_date: '2025-12-31',
            status: 'closed', closed_at: '2026-01-05',
          }],
        };
      }
      return base ? base(sql) : { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.revalueForeignBalances('comp-1', 'user-1', '2025-06-30');

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/2025/);
    expect(res.error).toMatch(/مقفلة/);
    expect(tx, 'no JE is booked into a closed year').toHaveLength(0);
  });

  it('refuses to revalue into a filed tax period (Phase 3 gate)', async () => {
    const { adapter, tx } = revalAdapter([], []);
    const base = (adapter.query as ReturnType<typeof vi.fn>).getMockImplementation();
    (adapter.query as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string) => {
      if (sql.includes('FROM tax_periods')) {
        return {
          success: true,
          rows: [{
            id: 'tp-1', company_id: 'comp-1', country_code: 'YE', period_type: 'quarterly',
            start_date: '2026-07-01', end_date: '2026-09-30',
            status: 'filed', filed_at: '2026-10-05',
          }],
        };
      }
      return base ? base(sql) : { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.revalueForeignBalances('comp-1', 'user-1', '2026-09-30');

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/الفترة الضريبية مغلقة/);
    expect(tx, 'no JE is booked into a filed period').toHaveLength(0);
  });

  it('books incremental gains/losses and stamps last_reval_rate', async () => {
    const { adapter, tx } = revalAdapter(
      // USD 800 outstanding @ 1500, never revalued → receivable gain 800×100
      [{ id: 's1', invoice_number: 'INV-U', currency_code: 'USD', total_amount: 1000, out: 800, exchange_rate: 1500, base_currency_amount: 1500000, last_reval_rate: null }],
      // USD 500 outstanding, last revalued @ 1550, now 1600 → owe more → loss 500×50
      [{ id: 'p1', invoice_number: 'PINV-U', currency_code: 'USD', total_amount: 500, out: 500, exchange_rate: 1500, base_currency_amount: 750000, last_reval_rate: 1550 }]
    );
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.revalueForeignBalances('comp-1', 'user-1', '2026-09-30');
    expect(res.success, res.error || '').toBe(true);
    expect(res.data?.lines).toBe(2);
    expect(res.data?.reference).toBe('FX-2026-09-30');
    expect(res.data?.gain).toBe(80000);
    expect(res.data?.loss).toBe(25000);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    const n = (flat.length - 8) / 4;
    const legs = Array.from({ length: n }, (_, i) => ({
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    const dr = legs.reduce((s, l) => s + l.debit, 0);
    const cr = legs.reduce((s, l) => s + l.credit, 0);
    expect(dr).toBe(cr);
    expect(dr).toBe(105000);
    // anchors stamped for next run
    const stamps = tx.filter((q) => q.sql.includes('SET last_reval_rate'));
    expect(stamps).toHaveLength(2);
    expect(stamps.every((q) => Number(q.params?.[0]) === 1600)).toBe(true);
  });

  it('skips base-currency invoices and returns empty when nothing moves', async () => {
    const { adapter } = revalAdapter([], []);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.revalueForeignBalances('comp-1', 'user-1', '2026-09-30');
    expect(res.success).toBe(true);
    expect(res.data?.lines).toBe(0);
  });

  it('books a loss when the receivable lost base value', async () => {
    const { adapter, tx } = revalAdapter(
      // USD 1000 outstanding @ 1700, rate now 1600 → loss 100,000
      [{ id: 's1', invoice_number: 'INV-D', currency_code: 'USD', total_amount: 1000, out: 1000, exchange_rate: 1700, base_currency_amount: 1700000, last_reval_rate: null }],
      []
    );
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.revalueForeignBalances('comp-1', 'user-1', '2026-09-30');
    expect(res.success).toBe(true);
    expect(res.data?.loss).toBe(100000);
    expect(res.data?.gain).toBe(0);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    expect(je).toBeDefined();
  });
});

describe('accountingApi.postVoucher — treasury floor (Phase 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const VOUCHER_ROW = {
    id: 'v-1',
    status: 'draft',
    voucher_number: 'PV-T',
    date: '2026-09-01',
    amount: 50000,
    base_currency_amount: 50000,
    payment_method: 'cash',
    cash_box_id: 'box-1',
    supplier_id: '00000000-0000-0000-0000-000000000020',
    expense_account_id: null,
    invoice_id: null,
    amount_applied: 0,
    base_currency_applied: 0,
  };

  function treasuryAdapter(boxBalance: number, policies: Record<string, string> = {}) {
    return makeMockAdapter(async (sql, params) => {
      if (sql.includes('FROM payment_vouchers')) return { success: true, rows: [VOUCHER_ROW] };
      if (sql.includes('FROM settings')) {
        const key = String(params[1]);
        const v = policies[key];
        return { success: true, rows: v === undefined ? [] : [{ value: v }] };
      }
      if (sql.includes('FROM cash_boxes')) {
        return { success: true, rows: [{ account_id: 'box-acc-1' }] };
      }
      // GL balance of the box account: SUM(debit - credit)
      if (sql.includes('SUM(') && sql.includes('journal_entries')) {
        return { success: true, rows: [{ balance: boxBalance }] };
      }
      if (sql.includes('default_accounts')) {
        return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
      }
      return { success: true, rows: [] };
    });
  }

  it('blocks posting a payment when the box cannot cover it', async () => {
    const adapter = treasuryAdapter(1000);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postVoucher('v-1', 'comp-1', 'payment', 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/الخزينة/);
    expect(adapter.transaction).not.toHaveBeenCalled();
  });

  it('passes the gate when the override policy allows it', async () => {
    const adapter = treasuryAdapter(1000, { 'policy.allow_negative_cashbox': 'true' });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postVoucher('v-1', 'comp-1', 'payment', 'user-1');
    // The treasury gate must not be the reason for failure anymore — whatever
    // happens downstream (JE builder consults the same mock), it is not a
    // cashbox refusal.
    expect(res.error || '').not.toMatch(/الخزينة/);
  });

  it('posts cleanly when the box covers the amount', async () => {
    const adapter = treasuryAdapter(99999999);
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await accountingApi.postVoucher('v-1', 'comp-1', 'payment', 'user-1');
    expect(res.error || '').not.toMatch(/الخزينة/);
  });

  it('refuses posting inside a closed fiscal year (Phase 5)', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM payment_vouchers')) return { success: true, rows: [VOUCHER_ROW] };
      if (sql.includes('FROM accounting_periods')) {
        return {
          success: true,
          rows: [{
            id: 'p1', company_id: 'comp-1', year: 2026,
            start_date: '2026-01-01', end_date: '2026-12-31',
            status: 'closed', closed_at: '2027-01-05',
          }],
        };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    // VOUCHER_ROW is dated 2026-09-01, inside closed 2026.
    const res = await accountingApi.postVoucher('v-1', 'comp-1', 'payment', 'user-1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/مقفلة/);
    expect(adapter.transaction).not.toHaveBeenCalled();
  });
});

describe('accountingApi.getCashFlow — IAS 7 indirect (Phase 5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Scenario books (signed balances): AR 1000→1400, AP 500→700,
  // inventory 2000→2300, VAT 100→160, payroll 300→330, cash 5000→5600.
  // Period P&L: revenue 10000 Cr, expenses 8000 Dr → net 2000.
  // Depreciation JE: Dr 52601 400. Capex: Dr 12101 1500.
  function cashAdapter() {
    return makeMockAdapter(async (sql, params) => {
      const has = (s: string) => sql.includes(s);
      const par = (s: string) => (params || []).map(String).includes(s);
      // Movement queries (SUM dr/cr with a date window; prefixes ride params).
      if (has('AS dr')) {
        if (par('4%') && !par('5%')) return { success: true, rows: [{ dr: 0, cr: 10000 }] };
        if (par('5%')) return { success: true, rows: [{ dr: 8000, cr: 0 }] };
        if (par('526%')) return { success: true, rows: [{ dr: 400, cr: 0 }] };
        if (par('12101%')) return { success: true, rows: [{ dr: 1500, cr: 0 }] };
        return { success: true, rows: [{ dr: 0, cr: 0 }] };
      }
      if (has('DSP-%')) return { success: true, rows: [{ inflow: 0 }] };
      // Configured depreciation account: none (falls back to code scan).
      if (has('FROM default_accounts')) return { success: true, rows: [] };
      // Signed BS balances: [112, 211, 113, 213, 215, 3, 111] × begin/end.
      if (has('AS bal')) {
        // Distinguish begin vs end by the asOf param ($2).
        const asOf = String((params || [])[1]);
        const afterPeriod = asOf >= '2026-09-30';
        if (par('112%')) return { success: true, rows: [{ bal: afterPeriod ? 1400 : 1000 }] };
        if (par('211%')) return { success: true, rows: [{ bal: afterPeriod ? 700 : 500 }] };
        if (par('113%')) return { success: true, rows: [{ bal: afterPeriod ? 2300 : 2000 }] };
        if (par('213%')) return { success: true, rows: [{ bal: afterPeriod ? 160 : 100 }] };
        if (par('215%')) return { success: true, rows: [{ bal: afterPeriod ? 330 : 300 }] };
        if (par('3%')) return { success: true, rows: [{ bal: afterPeriod ? 20000 : 20000 }] };
        if (par('111%')) return { success: true, rows: [{ bal: afterPeriod ? 5600 : 5000 }] };
        return { success: true, rows: [{ bal: 0 }] };
      }
      return { success: true, rows: [] };
    });
  }

  it('rejects inverted ranges', async () => {
    const adapter = cashAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await accountingApi.getCashFlow('comp-1', '2026-09-30', '2026-09-01');
    expect(res.success).toBe(false);
  });

  it('builds operating/investing/financing from JE movements + BS changes', async () => {
    const adapter = cashAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await accountingApi.getCashFlow('comp-1', '2026-09-01', '2026-09-30');
    expect(res.success, res.error || '').toBe(true);
    if (!res.success || !res.data) return;
    const d = res.data;
    const get = (rows: { key: string; amount: number }[], key: string) =>
      rows.find((l) => l.key === key)?.amount ?? NaN;
    // Operating: 2000 profit + 400 dep − 400 AR + 200 AP − 300 inv + 60 VAT + 30 payroll.
    expect(get(d.operating, 'netProfit')).toBe(2000);
    expect(get(d.operating, 'depreciation')).toBe(400);
    expect(get(d.operating, 'receivablesChange')).toBe(-400);
    expect(get(d.operating, 'payablesChange')).toBe(200);
    expect(get(d.operating, 'inventoryChange')).toBe(-300);
    expect(get(d.operating, 'vatChange')).toBe(60);
    expect(get(d.operating, 'payrollChange')).toBe(30);
    expect(d.operatingTotal).toBe(1990);
    // Investing: −1500 capex, no proceeds.
    expect(get(d.investing, 'capex')).toBe(-1500);
    expect(d.investingTotal).toBe(-1500);
    // Financing: equity flat.
    expect(d.financingTotal).toBe(0);
    expect(d.netChange).toBe(490);
    // Reconciliation: actual treasury moved 600 vs computed 490 → +110 unexplained.
    expect(d.cashBegin).toBe(5000);
    expect(d.cashEnd).toBe(5600);
    expect(d.cashChange).toBe(600);
    expect(d.unexplained).toBe(-110);
  });

  it('Phase-64: desktop path fetches all aggregates in ONE RPC call and assembles identical lines', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getCashFlowAggregates = vi.fn(async () => ({
      success: true,
      rows: [{
        rev_net_credit: 10000, exp_net_debit: 8000, dep_net: 400, dep_only: 0, dep_overlap: 0,
        ar_end: 1400, ar_begin: 1000, ap_end: 700, ap_begin: 500, inv_end: 2300, inv_begin: 2000,
        vat_end: 160, vat_begin: 100, pay_end: 330, pay_begin: 300, cash_end: 5600, cash_begin: 5000,
        equity_end: 20000, equity_begin: 20000, capex_net: 1500, proceeds: 0,
      }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { getCashFlowAggregates } },
    });
    try {
      const res = await accountingApi.getCashFlow('comp-1', '2026-09-01', '2026-09-30');
      expect(res.success, res.error || '').toBe(true);
      expect(getCashFlowAggregates).toHaveBeenCalledTimes(1);
      expect(getCashFlowAggregates).toHaveBeenCalledWith({
        fromDate: '2026-09-01', toDate: '2026-09-30', beginDate: '2026-08-31',
      });
      expect(adapter.query).not.toHaveBeenCalled();
      if (!res.success || !res.data) return;
      const get = (rows: { key: string; amount: number }[], key: string) =>
        rows.find((l) => l.key === key)?.amount ?? NaN;
      expect(get(res.data.operating, 'netProfit')).toBe(2000);
      expect(get(res.data.operating, 'depreciation')).toBe(400);
      expect(res.data.operatingTotal).toBe(1990);
      expect(res.data.netChange).toBe(490);
      expect(res.data.unexplained).toBe(-110);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('omits zero lines (empty period = empty sections)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [{ dr: 0, cr: 0, bal: 0 }] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await accountingApi.getCashFlow('comp-1', '2026-09-01', '2026-09-30');
    expect(res.success).toBe(true);
    if (!res.success || !res.data) return;
    expect(res.data.operating).toHaveLength(0);
    expect(res.data.investing).toHaveLength(0);
    expect(res.data.financing).toHaveLength(0);
    expect(res.data.netChange).toBe(0);
    expect(res.data.unexplained).toBe(0);
  });
});

describe('accountingApi.deleteAccount — the hierarchy guard (0042)', () => {
  const ACCOUNT_ID = '33333333-3333-3333-3333-333333333333';
  const COMPANY_ID = '22222222-2222-2222-2222-222222222222';

  function adapter(childCount: number) {
    const seen: string[] = [];
    const adapter = makeMockAdapter(async (sql) => {
      seen.push(sql);
      if (/FROM accounts WHERE parent_id/.test(sql)) return { success: true, rows: [{ count: childCount }] };
      if (/FROM journal_entries/.test(sql)) return { success: true, rows: [{ count: 0 }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return seen;
  }

  it('refuses a parent with children and names the count', async () => {
    const seen = adapter(3);
    const res = await accountingApi.deleteAccount(ACCOUNT_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/3/);
    // the journal check and the delete must not even be reached
    expect(seen.some((s) => /^DELETE FROM accounts/.test(s))).toBe(false);
  });

  it('still refuses an account that has journal entries', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (/FROM accounts WHERE parent_id/.test(sql)) return { success: true, rows: [{ count: 0 }] };
      if (/FROM journal_entries/.test(sql)) return { success: true, rows: [{ count: 5 }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await accountingApi.deleteAccount(ACCOUNT_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/قيود/);
  });

  it('deletes a childless, entry-free account', async () => {
    const seen = adapter(0);
    const res = await accountingApi.deleteAccount(ACCOUNT_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    expect(seen.some((s) => /^DELETE FROM accounts/.test(s))).toBe(true);
  });

  it('fails closed when the hierarchy check itself fails', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (/FROM accounts WHERE parent_id/.test(sql)) return { success: false, error: 'db down' };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await accountingApi.deleteAccount(ACCOUNT_ID, COMPANY_ID);
    expect(res.success).toBe(false);
  });
});
