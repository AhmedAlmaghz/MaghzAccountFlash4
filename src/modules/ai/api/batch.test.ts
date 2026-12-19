import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./index', () => ({
  aiApi: {
    batchCreate: vi.fn(),
    batchGet: vi.fn(),
    batchList: vi.fn(),
    batchSetStatus: vi.fn(),
    batchRetryFailed: vi.fn(),
    batchRecover: vi.fn(),
    batchClear: vi.fn(),
  },
}));

import { aiApi } from './index';
import {
  cancelBatch,
  clearQueue,
  enqueueBatch,
  getBatch,
  findResumableBatches,
  pauseBatch,
  recoverBatch,
  retryFailedBatch,
  unpauseBatch,
} from './batch';
import { registerTool, clearToolRegistry } from '../tools/registry';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import type { User } from '@/modules/auth/types';

const mockedApi = vi.mocked(aiApi, true);

const adminUser: User = { id: 'u1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };

function writeTool(name: string, permission: 'sales.create' | 'sales.post' = 'sales.create') {
  registerTool({
    name,
    labelAr: 'أداة',
    descriptionAr: 'وصف',
    permission,
    dangerLevel: 'write',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({}),
  });
}

describe('enqueueBatch', () => {
  beforeEach(() => {
    clearToolRegistry();
    vi.clearAllMocks();
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    useAuthStore.getState().login(adminUser);
    writeTool('sales.create_invoice');
    writeTool('sales.post_invoice', 'sales.post');
  });

  it('rejects empty batches', async () => {
    const res = await enqueueBatch({ items: [] });
    expect(res.success).toBe(false);
    expect(mockedApi.batchCreate).not.toHaveBeenCalled();
  });

  it('accepts oversized lists as ONE batch (no 500 cap, no splitting — Phase-22)', async () => {
    mockedApi.batchCreate.mockResolvedValue({
      success: true,
      data: { batchId: 'b-big', total: 501, inserted: 501, deduped: 0 },
    });
    const items = Array.from({ length: 501 }, (_, i) => ({ tool: 'sales.create_invoice', args: { i } }));
    const res = await enqueueBatch({ items });
    expect(res.success).toBe(true);
    expect(mockedApi.batchCreate).toHaveBeenCalledOnce();
    const payload = mockedApi.batchCreate.mock.calls[0][0] as { items: unknown[] };
    expect(payload.items).toHaveLength(501);
  });

  it('rejects unknown tools before writing anything', async () => {
    const res = await enqueueBatch({ items: [{ tool: 'nope.missing', args: {} }] });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/غير معروفة/);
    expect(mockedApi.batchCreate).not.toHaveBeenCalled();
  });

  it('Phase-24: rejects posting items when the request did not ask to post', async () => {
    const res = await enqueueBatch({
      items: [
        { tool: 'sales.create_invoice', args: { x: 1 } },
        { tool: 'sales.post_invoice', args: { x: 2 } },
      ],
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/ترحيل ممنوع|أداة ترحيل/);
    expect(mockedApi.batchCreate).not.toHaveBeenCalled();
  });

  it('rejects read tools (batches are writes-only)', async () => {
    registerTool({
      name: 'sales.get_invoices',
      labelAr: 'أداة',
      descriptionAr: 'وصف',
      permission: 'sales.view',
      dangerLevel: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({}),
    });
    const res = await enqueueBatch({ items: [{ tool: 'sales.get_invoices', args: {} }] });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/قراءة/);
  });

  it('rejects DAG violations (forward refs) before writing', async () => {
    const res = await enqueueBatch({
      items: [{ tool: 'sales.create_invoice', args: {}, after: 1 }, { tool: 'sales.create_invoice', args: {} }],
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/سابق فقط/);
    expect(mockedApi.batchCreate).not.toHaveBeenCalled();
  });

  it('creates the batch with resolved seq + idempotency keys', async () => {
    mockedApi.batchCreate.mockResolvedValue({ success: true, data: { batchId: 'b1', total: 2, inserted: 2 } });
    // Phase-24: posting items require the ORIGINATING request's explicit
    // posting intent — this fixture stamps it (the real stamp comes from
    // the engine's text detector via ctx).
    const res = await enqueueBatch({
      title: 'دفعة اختبار',
      kind: 'sales_invoice',
      postRequested: true,
      items: [
        { tool: 'sales.create_invoice', args: { x: 1 }, ref: 'first' },
        { tool: 'sales.post_invoice', args: { x: 2 }, after: 'first' },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.data?.batchId).toBe('b1');
    const payload = mockedApi.batchCreate.mock.calls[0][0];
    expect(payload.companyId).toBe('c1');
    expect(payload.userId).toBe('u1');
    expect(payload.title).toBe('دفعة اختبار');
    expect(payload.items).toHaveLength(2);
    expect(payload.items[1].after_seq).toBe(0);
    expect(payload.items[0].idempotency_key).toBeTruthy();
    expect(payload.items[0].idempotency_key).not.toBe(payload.items[1].idempotency_key);
  });

  it('forwards display labels to the bridge', async () => {
    mockedApi.batchCreate.mockResolvedValue({ success: true, data: { batchId: 'b1', total: 1, inserted: 1 } });
    await enqueueBatch({
      items: [{ tool: 'sales.create_invoice', args: {}, label: 'مستندنا — كما هو' }],
    });
    expect(mockedApi.batchCreate.mock.calls[0][0].items[0].label).toBe('مستندنا — كما هو');
  });

  it('surfaces bridge errors honestly', async () => {
    mockedApi.batchCreate.mockResolvedValue({ success: false, error: 'DB down' });
    const res = await enqueueBatch({ items: [{ tool: 'sales.create_invoice', args: {} }] });
    expect(res.success).toBe(false);
    expect(res.error).toBe('DB down');
  });
});

describe('getBatch / listBatches / findResumableBatches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    useAuthStore.getState().login(adminUser);
  });

  it('getBatch forwards context and returns the detail', async () => {
    mockedApi.batchGet.mockResolvedValue({ success: true, data: { id: 'b1' } as never });
    const res = await getBatch('b1');
    expect(res.success).toBe(true);
    expect(mockedApi.batchGet).toHaveBeenCalledWith('c1', 'u1', 'b1');
  });

  it('pause/unpause/cancel forward the transition with context', async () => {
    mockedApi.batchSetStatus.mockResolvedValue({ success: true, data: { status: 'paused', skipped: 0 } });
    expect((await pauseBatch('b1')).success).toBe(true);
    expect(mockedApi.batchSetStatus).toHaveBeenCalledWith('c1', 'u1', 'b1', 'paused');
    await unpauseBatch('b1');
    expect(mockedApi.batchSetStatus).toHaveBeenCalledWith('c1', 'u1', 'b1', 'running');
    await cancelBatch('b1');
    expect(mockedApi.batchSetStatus).toHaveBeenCalledWith('c1', 'u1', 'b1', 'cancelled');
  });

  it('retryFailedBatch forwards and returns the requeued count', async () => {
    mockedApi.batchRetryFailed.mockResolvedValue({ success: true, data: { requeued: 3 } });
    const res = await retryFailedBatch('b1');
    expect(res).toEqual({ success: true, data: { requeued: 3 } });
    expect(mockedApi.batchRetryFailed).toHaveBeenCalledWith('c1', 'u1', 'b1');
  });

  it('recoverBatch forwards crash recovery with context', async () => {
    mockedApi.batchRecover.mockResolvedValue({
      success: true,
      data: { recoveredFailed: 1, recoveredSkipped: 2, finalStatus: 'partial' },
    });
    const res = await recoverBatch('b1');
    expect(res).toEqual({
      success: true,
      data: { recoveredFailed: 1, recoveredSkipped: 2, finalStatus: 'partial' },
    });
    expect(mockedApi.batchRecover).toHaveBeenCalledWith('c1', 'u1', 'b1');
  });

  it('surfaces bridge errors from status transitions honestly', async () => {
    mockedApi.batchSetStatus.mockResolvedValue({ success: false, error: 'gone' });
    const res = await pauseBatch('b1');
    expect(res.success).toBe(false);
    expect(res.error).toBe('gone');
  });

  it('clearQueue forwards context and returns the zeroed counts', async () => {
    mockedApi.batchClear.mockResolvedValue({
      success: true, data: { cancelled: 2, skipped: 5, cleared: 1 },
    });
    const res = await clearQueue();
    expect(res).toEqual({
      success: true, data: { cancelled: 2, skipped: 5, cleared: 1 },
    });
    expect(mockedApi.batchClear).toHaveBeenCalledWith('c1', 'u1');
  });

  it('clearQueue surfaces bridge errors honestly', async () => {
    mockedApi.batchClear.mockResolvedValue({ success: false, error: 'gone' });
    const res = await clearQueue();
    expect(res.success).toBe(false);
    expect(res.error).toBe('gone');
  });

  it('findResumableBatches merges running + paused without dupes', async () => {
    const running = { id: 'b1', status: 'running', totalCount: 2, doneCount: 1, failedCount: 0, skippedCount: 0 };
    const paused = { id: 'b1', status: 'running', totalCount: 2, doneCount: 1, failedCount: 0, skippedCount: 0 };
    const paused2 = { id: 'b2', status: 'paused', totalCount: 2, doneCount: 1, failedCount: 0, skippedCount: 0 };
    mockedApi.batchList.mockImplementation(async (_c, _u, status) => ({
      success: true,
      data: (status === 'running' ? [running] : [paused, paused2]) as never,
    }));
    mockedApi.batchGet.mockImplementation(async (_c, _u, id) => ({
      success: true,
      data: {
        id,
        status: id === 'b2' ? 'paused' : 'running',
        totalCount: 2,
        items: [{ seq: 1, toolName: 'sales.create_invoice', status: 'queued' }],
      } as never,
    }));
    const res = await findResumableBatches();
    expect(res.map((b) => b.id).sort()).toEqual(['b1', 'b2']);
  });

  it('findResumableBatches excludes drafts and batches with nothing left to resume', async () => {
    const draft = { id: 'draft1', status: 'draft', totalCount: 3, doneCount: 0, failedCount: 0, skippedCount: 0, updatedAt: new Date().toISOString() };
    const doneRunning = { id: 'stuck', status: 'running', totalCount: 1, doneCount: 1, failedCount: 0, skippedCount: 0 };
    const partialPermanent = { id: 'perm', status: 'partial', totalCount: 1, doneCount: 0, failedCount: 1, skippedCount: 0, updatedAt: new Date().toISOString() };
    mockedApi.batchList.mockImplementation(async (_c, _u, status) => ({
      success: true,
      data: (status === 'draft' ? [draft] : status === 'running' ? [doneRunning] : status === 'partial' ? [partialPermanent] : []) as never,
    }));
    mockedApi.batchGet.mockImplementation(async (_c, _u, id) => ({
      success: true,
      data: id === 'perm'
        ? {
            id, status: 'partial', totalCount: 1, failedCount: 1,
            items: [{ seq: 0, toolName: 'sales.create_invoice', status: 'failed', lastError: 'bad', errorCode: 'UNRESOLVED_REF' }],
          }
        : { id, status: 'running', totalCount: 1, doneCount: 1, items: [{ seq: 0, toolName: 'sales.create_invoice', status: 'done' }] },
    }));
    const res = await findResumableBatches();
    expect(res).toEqual([]);
  });
});
