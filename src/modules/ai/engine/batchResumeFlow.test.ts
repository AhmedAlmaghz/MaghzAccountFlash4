import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBatch: vi.fn(),
  batchRetryFailed: vi.fn(),
  batchSetStatus: vi.fn(),
  isBatchActive: vi.fn(() => false),
}));

vi.mock('../api/batch', () => ({ getBatch: mocks.getBatch }));
vi.mock('../api', () => ({
  aiApi: {
    batchRetryFailed: mocks.batchRetryFailed,
    batchSetStatus: mocks.batchSetStatus,
  },
}));
vi.mock('./batchRunner', () => ({
  isBatchActive: mocks.isBatchActive,
  batchProgressLine: vi.fn((d: { status?: string }) => `progress:${d.status ?? '?'}`),
}));

import { resumeBatch, type BatchResumeDeps } from './batchResume';

function fakeDeps(overrides: Partial<BatchResumeDeps> = {}) {
  const addMessage = vi.fn(() => 'msg-new');
  const deps: BatchResumeDeps = {
    companyId: 'co1',
    userId: 'u1',
    epoch: 5,
    currentEpoch: () => 5,
    isProcessing: () => false,
    setProcessing: vi.fn(),
    touchProgress: vi.fn(),
    addMessage,
    pushHistoryAssistant: vi.fn(),
    lastStoreContent: () => '',
    clearAbort: vi.fn(),
    startBatchRun: vi.fn(async () => null),
    ...overrides,
  };
  return { deps, addMessage };
}

const item = (over: Record<string, unknown>) => ({
  seq: 0, toolName: 'sales.create_invoice', label: null, args: null,
  status: 'queued', attempts: 0, lastError: null, errorCode: null, ...over,
});

describe('resumeBatch flow (Phase-11 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isBatchActive.mockReturnValue(false);
  });

  it('busy guard: processing already true → refuse without touching state', async () => {
    const { deps } = fakeDeps({ isProcessing: () => true });
    const r = await resumeBatch(deps, 'b1');
    expect(r.started).toBe(false);
    expect(deps.setProcessing).not.toHaveBeenCalled();
    expect(mocks.getBatch).not.toHaveBeenCalled();
  });

  it('done batch: honest not-started message mirrored to history', async () => {
    mocks.getBatch.mockResolvedValue({ success: true, data: { batchId: 'b1', status: 'done', title: 't', items: [] } });
    const { deps, addMessage } = fakeDeps();
    const r = await resumeBatch(deps, 'b1');
    expect(r.started).toBe(false);
    expect(r.message).toContain('مكتملة');
    expect(addMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'text' }));
    expect(deps.pushHistoryAssistant).toHaveBeenCalledWith(r.message);
    expect(deps.setProcessing).toHaveBeenCalledWith(false);
  });

  it('terminal partial with no pending: dedupes the repeated message', async () => {
    mocks.getBatch.mockResolvedValue({
      success: true,
      data: {
        batchId: 'b1', status: 'partial', title: 't', failedCount: 1,
        items: [item({ seq: 0, status: 'failed', lastError: 'boom' })],
      },
    });
    const first = fakeDeps();
    const r1 = await resumeBatch(first.deps, 'b1');
    expect(r1.started).toBe(false);
    expect(r1.message).toContain('لا جديد للاستئناف');
    // Second resume with the same last message: no new bubble/history push.
    const second = fakeDeps({ lastStoreContent: () => r1.message });
    const r2 = await resumeBatch(second.deps, 'b1');
    expect(r2).toEqual(r1);
    expect(second.addMessage).not.toHaveBeenCalled();
    expect(second.deps.pushHistoryAssistant).not.toHaveBeenCalled();
  });

  it('permanent failures refuse without a retry call', async () => {
    mocks.getBatch.mockResolvedValue({
      success: true,
      data: {
        batchId: 'b1', status: 'partial', title: 't', failedCount: 1,
        items: [
          item({ seq: 0, status: 'failed', errorCode: 'UNRESOLVED_REF', lastError: 'مرجع غير محلول' }),
          item({ seq: 1, status: 'queued' }),
        ],
      },
    });
    const { deps } = fakeDeps();
    const r = await resumeBatch(deps, 'b1');
    expect(r.started).toBe(false);
    expect(mocks.batchRetryFailed).not.toHaveBeenCalled();
  });

  it('paused batch unpauses and starts the worker', async () => {
    mocks.getBatch.mockResolvedValue({
      success: true,
      data: { batchId: 'b1', status: 'paused', title: 'دفعة اختبار', failedCount: 0, items: [item({ seq: 0, status: 'queued' })] },
    });
    mocks.batchSetStatus.mockResolvedValue({ success: true });
    const { deps } = fakeDeps();
    const r = await resumeBatch(deps, 'b1');
    expect(mocks.batchSetStatus).toHaveBeenCalledWith('co1', 'u1', 'b1', 'running');
    expect(r.started).toBe(true);
    expect(r.message).toContain('استئناف الدفعة');
    expect(deps.startBatchRun).toHaveBeenCalledWith('b1', 'msg-new');
    expect(deps.clearAbort).toHaveBeenCalledOnce();
  });

  it('epoch moved on: finally does NOT clear the newer cycle busy flag', async () => {
    mocks.getBatch.mockResolvedValue({ success: true, data: { batchId: 'b1', status: 'done', title: 't', items: [] } });
    const { deps } = fakeDeps({ currentEpoch: () => 99 });
    await resumeBatch(deps, 'b1');
    expect(deps.setProcessing).toHaveBeenCalledWith(true);
    expect(deps.setProcessing).not.toHaveBeenCalledWith(false);
  });
});
