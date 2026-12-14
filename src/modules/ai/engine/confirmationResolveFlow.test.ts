import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PendingToolCall, ToolContext } from '../types';

const mocks = vi.hoisted(() => ({
  executeToolCall: vi.fn(),
  checkJevPostingTool: vi.fn(),
}));

vi.mock('./toolExecutor', () => ({
  executeToolCall: mocks.executeToolCall,
  resolveTool: vi.fn(() => ({})),
}));

vi.mock('../jev/jevPostingGuard', () => ({
  checkJevPostingTool: mocks.checkJevPostingTool,
  isPostingGuardBlocked: (r: { verdict?: string } | null | undefined) => r?.verdict === 'block',
  postingBadge: (r: { badge?: unknown } | null | undefined) =>
    typeof r?.badge === 'string' ? r.badge : '',
}));

import { resolveConfirmationFlow, type ConfirmationResolveDeps } from './confirmationResolve';

const pendingCall: PendingToolCall = {
  callId: 'call-1',
  toolName: 'sales.create_invoice',
  label: 'فاتورة بيع',
  args: { customerName: 'أحمد' },
  argsSummary: 'ملخص أصلي',
  status: 'pending-confirmation',
  dangerLevel: 'post',
};

function fakeDeps(overrides: Partial<ConfirmationResolveDeps> = {}) {
  const state = { epochNow: 7 };
  const deps: ConfirmationResolveDeps = {
    companyId: 'co1',
    ctx: {} as unknown as ToolContext,
    epoch: 7,
    currentEpoch: () => state.epochNow,
    touchProgress: vi.fn(),
    setProcessing: vi.fn(),
    addMessage: vi.fn(),
    takePending: vi.fn(() => pendingCall),
    findMessageIdByCallId: vi.fn(() => 'msg-1'),
    toolCallStatus: vi.fn(() => 'pending-confirmation'),
    toolCallArgsSummary: vi.fn(() => 'ملخص حالي'),
    updateToolCall: vi.fn(),
    pushToolResultAfterPartner: vi.fn(),
    resumeLoopIfDrained: vi.fn(async () => {}),
    startBatchRun: vi.fn(async () => null),
    registerFailedAttempt: vi.fn(),
    markWriteSucceeded: vi.fn(),
    registerCompletedKey: vi.fn(),
    bumpWriteCounter: vi.fn(),
    ...overrides,
  };
  return { deps, state };
}

const updateCalls = (deps: ConfirmationResolveDeps) =>
  vi.mocked(deps.updateToolCall).mock.calls.map((c) => c[1]);

describe('resolveConfirmationFlow (Phase-12 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkJevPostingTool.mockResolvedValue({
      result: { verdict: 'safe', reason: '', badge: '' },
    });
    mocks.executeToolCall.mockResolvedValue({ ok: true, result: { invoiceId: 'INV-1' } });
  });

  it('unknown callId: already pruned elsewhere — pure no-op', async () => {
    const { deps } = fakeDeps({ takePending: vi.fn(() => undefined) });
    await resolveConfirmationFlow(deps, 'nope', true);
    expect(deps.setProcessing).not.toHaveBeenCalled();
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
  });

  it('already executing (double activation): refuses before any state change', async () => {
    const { deps } = fakeDeps({ toolCallStatus: vi.fn(() => 'executing') });
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(deps.setProcessing).not.toHaveBeenCalled();
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
  });

  it('approved success: executes, books ledger/counters, pushes result, resumes loop', async () => {
    const { deps } = fakeDeps();
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(mocks.executeToolCall).toHaveBeenCalledOnce();
    expect(updateCalls(deps).map((p) => p.status)).toEqual(['executing', 'success']);
    expect(deps.markWriteSucceeded).toHaveBeenCalledWith('sales.create_invoice');
    expect(deps.registerCompletedKey).toHaveBeenCalledOnce();
    expect(deps.bumpWriteCounter).toHaveBeenCalledOnce();
    const pushed = vi.mocked(deps.pushToolResultAfterPartner).mock.calls[0][1];
    expect(pushed).toContain('INV-1');
    expect(deps.resumeLoopIfDrained).toHaveBeenCalledOnce();
    expect(deps.setProcessing).toHaveBeenCalledWith(false);
  });

  it('approved batch tool: runs the batch inside the confirmation and enriches the result', async () => {
    mocks.executeToolCall.mockResolvedValue({
      ok: true,
      result: { startBatchRun: 'batch-9', queued: 2 },
    });
    const startBatchRun = vi.fn(async () => ({
      status: 'partial', doneCount: 1, failedCount: 1, totalCount: 2, items: [],
    }));
    const { deps } = fakeDeps({ startBatchRun: startBatchRun as never });
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(startBatchRun).toHaveBeenCalledWith('batch-9', 'msg-1');
    const pushed = vi.mocked(deps.pushToolResultAfterPartner).mock.calls[0][1];
    expect(pushed).toContain('batch-9');
    expect(pushed).toContain('batchOutcome');
  });

  it('posting guard block: never executes, marks card error, resumes with the reason', async () => {
    mocks.checkJevPostingTool.mockResolvedValue({
      result: { verdict: 'block', reason: 'الفترة مقفلة', badge: '⛔ JEV' },
    });
    const { deps } = fakeDeps();
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    const errPatch = updateCalls(deps).find((p) => p.status === 'error');
    expect(errPatch?.resultSummary).toContain('تم منع التنفيذ بواسطة JEV');
    expect(errPatch?.resultSummary).toContain('الفترة مقفلة');
    expect(deps.registerFailedAttempt).toHaveBeenCalledOnce();
    expect(deps.resumeLoopIfDrained).toHaveBeenCalledOnce();
  });

  it('execution failure: card error + failed-attempt bookkeeping + guidance pushed', async () => {
    mocks.executeToolCall.mockResolvedValue({
      ok: false,
      error: 'قيد مكرر',
      errorClass: {
        code: 'DUPLICATE', userMessage: 'مكرر', reason: 'وجد قيد مشابه',
        fixHint: 'راجع القيود', retryable: false,
      },
    });
    const { deps } = fakeDeps();
    await resolveConfirmationFlow(deps, 'call-1', true);
    const errPatch = updateCalls(deps).find((p) => p.status === 'error');
    expect(errPatch?.resultSummary).toBe('قيد مكرر');
    expect(deps.registerFailedAttempt).toHaveBeenCalledOnce();
    expect(deps.markWriteSucceeded).not.toHaveBeenCalled();
    const pushed = vi.mocked(deps.pushToolResultAfterPartner).mock.calls[0][1];
    expect(pushed).toContain('خطأ: قيد مكرر');
    expect(pushed).toContain('DUPLICATE');
  });

  it('rejected: no guard check, no execution, rejected card + terminal instruction to model', async () => {
    const { deps } = fakeDeps();
    await resolveConfirmationFlow(deps, 'call-1', false);
    expect(mocks.checkJevPostingTool).not.toHaveBeenCalled();
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    const rej = updateCalls(deps).find((p) => p.status === 'rejected');
    expect(rej?.resultSummary).toBe('تم رفض العملية من المستخدم');
    const pushed = vi.mocked(deps.pushToolResultAfterPartner).mock.calls[0][1];
    expect(pushed).toContain('لا تحاول التنفيذ مرة أخرى');
    expect(deps.resumeLoopIfDrained).toHaveBeenCalledOnce();
  });

  it('epoch moved during execution: late success is dropped, newer cycle untouched', async () => {
    const { deps, state } = fakeDeps();
    mocks.executeToolCall.mockImplementation(async () => {
      state.epochNow = 99; // reset/dispose happened mid-flight
      return { ok: true, result: { invoiceId: 'INV-2' } };
    });
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(updateCalls(deps).map((p) => p.status)).toEqual(['executing']);
    expect(deps.registerCompletedKey).not.toHaveBeenCalled();
    expect(deps.resumeLoopIfDrained).not.toHaveBeenCalled();
    expect(deps.setProcessing).not.toHaveBeenCalledWith(false);
  });

  it('ledger registration throwing is swallowed (best-effort) and flow continues', async () => {
    const { deps } = fakeDeps({
      registerCompletedKey: vi.fn(() => { throw new Error('ledger down'); }),
    });
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(deps.bumpWriteCounter).toHaveBeenCalledOnce();
    expect(deps.pushToolResultAfterPartner).toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('execution throwing surfaces an honest error bubble and clears busy flag', async () => {
    mocks.executeToolCall.mockRejectedValue(new Error('network down'));
    const { deps } = fakeDeps();
    await resolveConfirmationFlow(deps, 'call-1', true);
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', content: 'network down' }),
    );
    expect(deps.setProcessing).toHaveBeenCalledWith(false);
  });
});
