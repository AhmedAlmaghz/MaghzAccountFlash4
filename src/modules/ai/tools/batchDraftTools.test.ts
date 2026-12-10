import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Phase-23 draft protocol tools (ai.plan_batch / ai.append_batch /
 * ai.commit_batch) + preview-by-id + draft-aware resume/status.
 * The batch API layer is mocked at the aiApi boundary; resolution logic
 * (resolveAppendItems) is exercised for real through appendBatch.
 */

vi.mock('../api/index', () => ({
  aiApi: {
    batchCreate: vi.fn(),
    batchAppend: vi.fn(),
    batchCommit: vi.fn(),
    batchIndex: vi.fn(),
    batchGet: vi.fn(),
    batchFindTwin: vi.fn(),
    batchList: vi.fn(),
  },
}));

vi.mock('../api/batch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/batch')>();
  return { ...actual };
});

import { batchTools } from './batchTools';
import { ensureToolsRegistered } from './index';
import { aiApi } from '../api/index';
import { useAuthStore } from '@/modules/auth/store';
import type { User } from '@/modules/auth/types';

// appendBatch validates items against the live registry (unknown tool →
// reject) AND the caller's permissions (canExecute), so register the real
// tool families and sign in an admin — the same posture batchTools.test
// uses (its ctx is synthetic; permissions come from the auth store).
ensureToolsRegistered();
const adminUser: User = { id: 'u1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };

const plan = batchTools.find((t) => t.name === 'ai.plan_batch')!;
const append = batchTools.find((t) => t.name === 'ai.append_batch')!;
const commit = batchTools.find((t) => t.name === 'ai.commit_batch')!;
const preview = batchTools.find((t) => t.name === 'ai.preview_batch')!;
const resume = batchTools.find((t) => t.name === 'ai.resume_batch')!;
const status = batchTools.find((t) => t.name === 'ai.batch_status')!;

const ctx = {
  companyId: 'c1',
  userId: 'u1',
  requestHash: 'u:abc123',
};

type MockApi = {
  batchCreate: ReturnType<typeof vi.fn>;
  batchAppend: ReturnType<typeof vi.fn>;
  batchCommit: ReturnType<typeof vi.fn>;
  batchIndex: ReturnType<typeof vi.fn>;
  batchGet: ReturnType<typeof vi.fn>;
  batchFindTwin: ReturnType<typeof vi.fn>;
  batchList: ReturnType<typeof vi.fn>;
};
const api = aiApi as unknown as MockApi;

const goodItem = (n: number) => ({ tool: 'sales.create_invoice', args: { amount: n } });

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.getState().login(adminUser);
  api.batchCreate.mockResolvedValue({ success: true, data: { batchId: 'b-draft', total: 0, inserted: 0 } });
  api.batchAppend.mockResolvedValue({ success: true, data: { appended: 2, deduped: 0, total: 2, firstSeq: 0 } });
  api.batchCommit.mockResolvedValue({ success: true, data: { batchId: 'b-draft', total: 2, expectedCount: 2 } });
  api.batchIndex.mockResolvedValue({ success: true, data: [] });
  api.batchGet.mockResolvedValue({
    success: true,
    data: {
      id: 'b-draft', kind: 'mixed', title: 'مسودة', status: 'draft',
      totalCount: 2, doneCount: 0, failedCount: 0, skippedCount: 0,
      expectedCount: 2, requestHash: 'u:abc123',
      createdAt: '2026-01-01', updatedAt: '2026-01-01',
      items: [
        { id: 'i1', seq: 0, toolName: 'sales.create_invoice', args: {}, afterSeq: null, label: null, ref: 'inv', status: 'queued', attempts: 0, lastError: null, errorCode: null, resultRef: null, resultData: null },
        { id: 'i2', seq: 1, toolName: 'accounting.create_receipt_voucher', args: {}, afterSeq: 0, label: null, ref: null, status: 'queued', attempts: 0, lastError: null, errorCode: null, resultRef: null, resultData: null },
      ],
    },
  });
});

describe('ai.plan_batch', () => {
  it('creates a DRAFT with expectedCount + requestHash stamped', async () => {
    const out = (await plan.execute({ title: 'فواتير اليوم', expectedCount: 57 }, ctx)) as Record<string, unknown>;
    expect(api.batchCreate).toHaveBeenCalledWith(expect.objectContaining({
      companyId: 'c1', userId: 'u1', status: 'draft', expectedCount: 57, requestHash: 'u:abc123', items: [],
    }));
    expect(out.batchId).toBe('b-draft');
    expect(String(out.summary)).toContain('57');
  });

  it('ignores a non-numeric expectedCount instead of poisoning the plan', async () => {
    await plan.execute({ expectedCount: 'fifty' }, ctx);
    const payload = api.batchCreate.mock.calls[0][0] as { expectedCount?: number | null };
    expect(payload.expectedCount).toBeNull();
  });
});

describe('ai.append_batch', () => {
  it('resolves against the draft index and appends (ref edge preserved)', async () => {
    // Producer already staged (seq 0, ref 'inv') — its key must NOT collide
    // with the voucher item being appended (different tool → different key).
    api.batchIndex.mockResolvedValue({
      success: true,
      data: [{ seq: 0, ref: 'inv', idempotencyKey: 'sales.create_invoice:deadbeef' }],
    });
    const out = (await append.execute({
      batchId: 'b-draft',
      items: [
        { tool: 'accounting.create_receipt_voucher', args: { amount: 5, invoiceId: '{{inv.id}}' } },
      ],
    }, ctx)) as Record<string, unknown>;
    expect(out.error).toBeUndefined();
    expect(out.appended).toBe(2); // mocked core response
    const payload = api.batchAppend.mock.calls[0][0] as {
      items: Array<{ depends_on?: { seqs: number[] } }>;
    };
    expect(payload.items[0].depends_on?.seqs).toEqual([0]);
  });

  it('refuses unknown-tool items WITHOUT calling append (RBAC wall shared)', async () => {
    const out = (await append.execute({
      batchId: 'b-draft',
      items: [{ tool: 'nope.nope', args: { a: 1 } }],
    }, ctx)) as Record<string, unknown>;
    expect(String(out.error)).toContain('غير معروفة');
    expect(api.batchAppend).not.toHaveBeenCalled();
    expect(api.batchIndex).not.toHaveBeenCalled();
  });

  it('requires batchId', async () => {
    const out = (await append.execute({ items: [goodItem(1)] }, ctx)) as Record<string, unknown>;
    expect(String(out.error)).toContain('batchId');
  });
});

describe('ai.commit_batch', () => {
  it('seals the draft and requests the worker run', async () => {
    const out = (await commit.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(api.batchCommit).toHaveBeenCalledWith({ companyId: 'c1', userId: 'u1', batchId: 'b-draft' });
    expect(out.startBatchRun).toBe('b-draft');
    expect(out.total).toBe(2);
  });

  it('refuses a non-draft batch (already sealed) without sealing again', async () => {
    api.batchGet.mockResolvedValueOnce({
      success: true,
      data: {
        id: 'b-draft', kind: 'mixed', title: 'x', status: 'running',
        totalCount: 2, doneCount: 0, failedCount: 0, skippedCount: 0,
        expectedCount: 2, requestHash: null, createdAt: '', updatedAt: '', items: [],
      },
    });
    const out = (await commit.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(String(out.error)).toContain('مُعتمدة');
    expect(api.batchCommit).not.toHaveBeenCalled();
  });

  it('refuses an empty draft (nothing staged to approve)', async () => {
    api.batchGet.mockResolvedValueOnce({
      success: true,
      data: {
        id: 'b-draft', kind: 'mixed', title: 'x', status: 'draft',
        totalCount: 0, doneCount: 0, failedCount: 0, skippedCount: 0,
        expectedCount: 5, requestHash: null, createdAt: '', updatedAt: '', items: [],
      },
    });
    const out = (await commit.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(String(out.error)).toContain('فارغة');
    expect(api.batchCommit).not.toHaveBeenCalled();
  });

  it('surfaces shortBy when staged < expected at commit time', async () => {
    api.batchCommit.mockResolvedValueOnce({ success: true, data: { batchId: 'b-draft', total: 2, expectedCount: 5 } });
    const out = (await commit.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(out.shortBy).toBe(3);
    expect(String(out.summary)).toContain('لم يُلحق');
  });
});

describe('ai.preview_batch by batchId', () => {
  it('renders the staged plan from persisted rows (no items needed)', async () => {
    const out = (await preview.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(out.verdict).toBe('ready');
    expect(String(out.plan)).toContain('sales.create_invoice');
    expect(String(out.plan)).toContain('accounting.create_receipt_voucher');
    expect(out.expectedCount).toBe(2);
  });
});

describe('ai.resume_batch draft awareness', () => {
  it('refuses to run a draft (points at append→commit instead)', async () => {
    const out = (await resume.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(out.resumed).toBe(false);
    expect(String(out.message)).toContain('مسودة');
    expect(out.startBatchRun).toBeUndefined();
  });
});

describe('ai.batch_status draft awareness', () => {
  it('includes expectedCount + errorsTotal in the detail answer', async () => {
    const out = (await status.execute({ batchId: 'b-draft' }, ctx)) as Record<string, unknown>;
    expect(out.expectedCount).toBe(2);
    expect(out.errorsTotal).toBe(0);
    expect(out.status).toBe('draft');
  });
});
