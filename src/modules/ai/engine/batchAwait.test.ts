import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  runBatch: vi.fn(),
}));

vi.mock('./batchRunner', () => ({
  runBatch: mocks.runBatch,
  batchProgressLine: vi.fn((d: { status?: string }) => `line:${d.status ?? '?'}`),
}));

import { runBatchToCompletion, reportBatchProgress, type BatchAwaitDeps } from './batchAwait';

function fakeDeps(overrides: Partial<BatchAwaitDeps> = {}): BatchAwaitDeps & {
  addMessage: ReturnType<typeof vi.fn>;
  pushHistoryAssistant: ReturnType<typeof vi.fn>;
  updateCard: ReturnType<typeof vi.fn>;
  ledger: { recordFromBatchDetail: ReturnType<typeof vi.fn>; registerCompletedKeys: ReturnType<typeof vi.fn> };
} {
  const ledger = {
    recordFromBatchDetail: vi.fn(),
    registerCompletedKeys: vi.fn(),
  };
  return {
    companyId: 'co1',
    userId: 'u1',
    epoch: 3,
    currentEpoch: () => 3,
    shouldStop: () => false,
    touchProgress: vi.fn(),
    hasCard: () => true,
    pinBatch: vi.fn(),
    updateCard: vi.fn(),
    updateMessageContent: vi.fn(),
    addMessage: vi.fn(),
    pushHistoryAssistant: vi.fn(),
    ledger: ledger as never,
    ...overrides,
  } as BatchAwaitDeps & {
    addMessage: ReturnType<typeof vi.fn>;
    pushHistoryAssistant: ReturnType<typeof vi.fn>;
    updateCard: ReturnType<typeof vi.fn>;
    ledger: { recordFromBatchDetail: ReturnType<typeof vi.fn>; registerCompletedKeys: ReturnType<typeof vi.fn> };
  };
}

describe('runBatchToCompletion (Phase-10 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('done: pins card, reports final status on the card, no duplicate bubble, ledger absorbed', async () => {
    const final = {
      batchId: 'b1', status: 'done', title: 'دفعة اختبار', totalCount: 1, doneCount: 1,
      failedCount: 0, skippedCount: 0, items: [],
    };
    mocks.runBatch.mockImplementation(async (_c: string, _u: string, _b: string, opts: { onProgress: (d: unknown) => void }) => {
      opts.onProgress({ status: 'running' });
      return final;
    });
    const deps = fakeDeps();
    const result = await runBatchToCompletion(deps, 'b1', 'msg-1');
    expect(result).toBe(final);
    expect(deps.pinBatch).toHaveBeenCalledWith('msg-1', 'b1');
    expect(deps.updateCard).toHaveBeenCalledWith('msg-1', { status: 'executing', resultSummary: 'line:running' });
    expect(deps.updateCard).toHaveBeenCalledWith('msg-1', { status: 'success', resultSummary: 'line:done' });
    // The card IS the result surface: no second bubble, no stray assistant
    // history turn before the tool result (it duplicated the summary and
    // broke the tool_call → tool_result wire order).
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.pushHistoryAssistant).not.toHaveBeenCalled();
    expect(deps.ledger.recordFromBatchDetail).toHaveBeenCalledWith(final);
    expect(deps.ledger.registerCompletedKeys).toHaveBeenCalledOnce();
  });

  it('resumed run without a card updates the existing message in place (no duplicate)', async () => {
    const final = {
      batchId: 'b1', status: 'partial', title: 'دفعة', totalCount: 2, doneCount: 1,
      failedCount: 1, skippedCount: 0,
      items: [{ seq: 1, toolName: 'sales.create_invoice', label: 'فاتورة', status: 'failed', lastError: 'boom' }],
    };
    mocks.runBatch.mockResolvedValue(final);
    const deps = fakeDeps({ hasCard: () => false });
    await runBatchToCompletion(deps, 'b1', 'msg-1');
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.updateMessageContent).toHaveBeenCalledWith('msg-1', expect.stringContaining('اكتملت الدفعة جزئياً'));
    expect(deps.pushHistoryAssistant).toHaveBeenCalledWith(expect.stringContaining('اكتملت الدفعة جزئياً'));
  });

  it('null final: error card, no message, no ledger', async () => {
    mocks.runBatch.mockResolvedValue(null);
    const deps = fakeDeps();
    const result = await runBatchToCompletion(deps, 'b1', 'msg-1');
    expect(result).toBeNull();
    expect(deps.updateCard).toHaveBeenCalledWith('msg-1', expect.objectContaining({ status: 'error' }));
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.ledger.recordFromBatchDetail).not.toHaveBeenCalled();
  });

  it('throw: error reported on the message + pushed to history, returns null', async () => {
    mocks.runBatch.mockRejectedValue(new Error('worker exploded'));
    const deps = fakeDeps({ hasCard: () => false });
    const result = await runBatchToCompletion(deps, 'b1', 'msg-9');
    expect(result).toBeNull();
    expect(deps.updateMessageContent).toHaveBeenCalledWith('msg-9', 'worker exploded');
    expect(deps.pushHistoryAssistant).toHaveBeenCalledWith('worker exploded');
  });

  it('epoch moved on: late completion is abandoned silently', async () => {
    mocks.runBatch.mockResolvedValue({ batchId: 'b1', status: 'done', items: [] });
    const deps = fakeDeps({ currentEpoch: () => 99 });
    const result = await runBatchToCompletion(deps, 'b1', 'msg-1');
    expect(result).toBeNull();
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.ledger.recordFromBatchDetail).not.toHaveBeenCalled();
  });

  it('reportBatchProgress prefers the card when present', () => {
    const deps = fakeDeps();
    reportBatchProgress(deps, 'm1', 'executing', 'line');
    expect(deps.updateCard).toHaveBeenCalledWith('m1', { status: 'executing', resultSummary: 'line' });
    expect(deps.updateMessageContent).not.toHaveBeenCalled();
  });
});
