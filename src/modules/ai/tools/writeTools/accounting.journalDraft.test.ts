import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * accounting.create_journal_entry must land as an UNPOSTED DRAFT by
 * default (2027-01-01 attached-chat audit): the tool previously called
 * createAndPostTransaction unconditionally, so every agent-created JE
 * posted immediately — then the user's explicit "post it" failed with
 * "Transaction is not in draft status", and a second identical JE was
 * created (duplicate posting). Posting now requires BOTH the
 * engine-stamped ctx.postRequested (explicit user request) AND
 * status:'posted' — mirroring the voucher tools' Phase-24 gate.
 */

vi.mock('@/modules/accounting/api', () => ({
  accountingApi: {
    createTransaction: vi.fn(),
    createAndPostTransaction: vi.fn(),
    getAccounts: vi.fn(),
    createPaymentVoucher: vi.fn(),
    createReceiptVoucher: vi.fn(),
    postVoucher: vi.fn(),
  },
}));
vi.mock('@/modules/sales/api', () => ({
  salesApi: { getOutstandingInvoicesForCustomer: vi.fn() },
}));
vi.mock('@/modules/purchases/api', () => ({
  purchasesApi: { getOutstandingInvoicesForSupplier: vi.fn() },
}));
vi.mock('@/core/api', () => ({
  getNextDocumentNumber: vi.fn(),
  getCashBoxes: vi.fn(),
}));
vi.mock('@/core/utils/journalEntryGenerator', () => ({
  getDefaultAccountId: vi.fn(),
}));

import { accountingWriteTools } from './accounting';
import { accountingApi } from '@/modules/accounting/api';
import { getNextDocumentNumber } from '@/core/api';
import type { ToolContext } from '../../types';

const ctx: ToolContext = {
  companyId: '00000000-0000-0000-0000-000000000001',
  userId: '00000000-0000-0000-0000-000000000002',
};
const postCtx: ToolContext = { ...ctx, postRequested: true };

const mockedApi = vi.mocked(accountingApi, true);

const DISCOUNT_ACCOUNT = '11111111-1111-4111-8111-111111111111';
const DEBTORS_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';

function findTool(name: string) {
  const t = accountingWriteTools.find((x) => x.name === name);
  if (!t?.execute) throw new Error(`tool ${name} not found`);
  return t;
}

const baseArgs = {
  description: 'تسوية خصم لعميل بسبب غلطة لاصق',
  entries: [
    { accountId: DISCOUNT_ACCOUNT, debit: 800, credit: 0 },
    { accountId: DEBTORS_ACCOUNT, credit: 800, debit: 0, partyType: 'customer', partyId: CUSTOMER_ID },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getNextDocumentNumber).mockResolvedValue({ success: true, number: 'JE-0007' } as never);
  mockedApi.createTransaction.mockResolvedValue({ success: true, id: 'tx-draft' } as never);
  mockedApi.createAndPostTransaction.mockResolvedValue({ success: true, id: 'tx-posted' } as never);
});

describe('accounting.create_journal_entry — draft by default', () => {
  it('creates an unposted draft when posting was not requested', async () => {
    const res = (await findTool('accounting.create_journal_entry').execute({ ...baseArgs }, ctx)) as Record<string, unknown>;
    expect(res.created).toBe(true);
    expect(res.status).toBe('draft');
    expect(res.transactionId).toBe('tx-draft');
    expect(res.reference).toBe('JE-0007');
    expect(mockedApi.createTransaction).toHaveBeenCalledTimes(1);
    expect(mockedApi.createAndPostTransaction).not.toHaveBeenCalled();
    const payload = vi.mocked(mockedApi.createTransaction).mock.calls[0][0] as unknown as {
      status: string;
      entries: Array<{ partyType?: string; partyId?: string }>;
    };
    expect(payload.status).toBe('draft');
    expect(payload.entries[1].partyType).toBe('customer');
    expect(payload.entries[1].partyId).toBe(CUSTOMER_ID);
  });

  it('status="posted" alone (model smuggle) still lands draft without an explicit user post request', async () => {
    const res = (await findTool('accounting.create_journal_entry').execute(
      { ...baseArgs, status: 'posted' },
      ctx,
    )) as Record<string, unknown>;
    expect(res.status).toBe('draft');
    expect(mockedApi.createTransaction).toHaveBeenCalledTimes(1);
    expect(mockedApi.createAndPostTransaction).not.toHaveBeenCalled();
  });

  it('posts only when the user explicitly requested posting AND status="posted"', async () => {
    const res = (await findTool('accounting.create_journal_entry').execute(
      { ...baseArgs, status: 'posted' },
      postCtx,
    )) as Record<string, unknown>;
    expect(res.status).toBe('posted');
    expect(res.journalPosted).toBe(true);
    expect(res.transactionId).toBe('tx-posted');
    expect(mockedApi.createAndPostTransaction).toHaveBeenCalledTimes(1);
    expect(mockedApi.createTransaction).not.toHaveBeenCalled();
  });

  it('explicit post request without status="posted" still lands draft', async () => {
    const res = (await findTool('accounting.create_journal_entry').execute({ ...baseArgs }, postCtx)) as Record<string, unknown>;
    expect(res.status).toBe('draft');
    expect(mockedApi.createTransaction).toHaveBeenCalledTimes(1);
    expect(mockedApi.createAndPostTransaction).not.toHaveBeenCalled();
  });
});
