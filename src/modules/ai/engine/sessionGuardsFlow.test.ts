import { describe, it, expect, vi, afterEach } from 'vitest';
import type { PendingToolCall } from '../types';
import {
  ensureCompanyScopeGuard,
  requestStopWatchdog,
  consumeAbortWatchdog,
  touchProgressWatchdog,
  stallSignatureWatchdog,
  recoverStuckWatchdog,
  type CompanyScopeDeps,
  type WatchdogDeps,
} from './sessionGuards';

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeScopeDeps(scoped: string | null) {
  const deps: CompanyScopeDeps = {
    scopedCompanyId: vi.fn(() => scoped),
    setScopedCompanyId: vi.fn(),
    clearTenantState: vi.fn(),
    bumpEpoch: vi.fn(),
    setSessionIdNull: vi.fn(),
  };
  return deps;
}

describe('ensureCompanyScopeGuard', () => {
  it('first scope (null): pins the tenant, clears nothing', () => {
    const deps = fakeScopeDeps(null);
    ensureCompanyScopeGuard(deps, 'co1');
    expect(deps.setScopedCompanyId).toHaveBeenCalledWith('co1');
    expect(deps.clearTenantState).not.toHaveBeenCalled();
    expect(deps.bumpEpoch).not.toHaveBeenCalled();
    expect(deps.setSessionIdNull).not.toHaveBeenCalled();
  });

  it('same tenant: pure no-op', () => {
    const deps = fakeScopeDeps('co1');
    ensureCompanyScopeGuard(deps, 'co1');
    expect(deps.setScopedCompanyId).not.toHaveBeenCalled();
    expect(deps.clearTenantState).not.toHaveBeenCalled();
    expect(deps.bumpEpoch).not.toHaveBeenCalled();
    expect(deps.setSessionIdNull).not.toHaveBeenCalled();
  });

  it('tenant switch: pin, clear state, bump epoch, detach session — in that order', () => {
    const deps = fakeScopeDeps('co1');
    ensureCompanyScopeGuard(deps, 'co2');
    expect(deps.setScopedCompanyId).toHaveBeenCalledWith('co2');
    expect(deps.clearTenantState).toHaveBeenCalledOnce();
    expect(deps.bumpEpoch).toHaveBeenCalledOnce();
    expect(deps.setSessionIdNull).toHaveBeenCalledOnce();
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];
    expect(order(deps.setScopedCompanyId)).toBeLessThan(order(deps.clearTenantState));
    expect(order(deps.clearTenantState)).toBeLessThan(order(deps.bumpEpoch));
    expect(order(deps.bumpEpoch)).toBeLessThan(order(deps.setSessionIdNull));
  });
});

const pending = (callId: string) => ({ callId }) as unknown as PendingToolCall;

function fakeWatchdogDeps(overrides: Partial<WatchdogDeps> = {}) {
  const deps: WatchdogDeps = {
    getAbortRequested: vi.fn(() => false),
    setAbortRequested: vi.fn(),
    setLastProgressAt: vi.fn(),
    lastProgressAt: vi.fn(() => 95000),
    iterationCount: vi.fn(() => 3),
    historyLength: vi.fn(() => 10),
    pendingWritesCount: vi.fn(() => 2),
    pendingWriteCalls: vi.fn(() => [pending('c1'), pending('c2')]),
    clearPendingWriteCalls: vi.fn(),
    clearFailedWriteAttempts: vi.fn(),
    bumpEpoch: vi.fn(),
    findMessageIdByCallId: vi.fn((id: string) => (id === 'c1' ? 'm1' : undefined)),
    updateToolCall: vi.fn(),
    pushToolResultAfterPartner: vi.fn(),
    addMessage: vi.fn(() => 'mx'),
    setProcessing: vi.fn(),
    ...overrides,
  };
  return deps;
}

describe('watchdog primitives', () => {
  it('requestStop raises the abort flag', () => {
    const deps = fakeWatchdogDeps();
    requestStopWatchdog(deps);
    expect(deps.setAbortRequested).toHaveBeenCalledWith(true);
  });

  it('consumeAbort reads and always resets the flag', () => {
    const raised = fakeWatchdogDeps({ getAbortRequested: vi.fn(() => true) });
    expect(consumeAbortWatchdog(raised)).toBe(true);
    expect(raised.setAbortRequested).toHaveBeenCalledWith(false);
    const lowered = fakeWatchdogDeps({ getAbortRequested: vi.fn(() => false) });
    expect(consumeAbortWatchdog(lowered)).toBe(false);
    expect(lowered.setAbortRequested).toHaveBeenCalledWith(false);
  });

  it('touchProgress stamps the heartbeat clock', () => {
    vi.spyOn(Date, 'now').mockReturnValue(123456);
    const deps = fakeWatchdogDeps();
    touchProgressWatchdog(deps);
    expect(deps.setLastProgressAt).toHaveBeenCalledWith(123456);
  });

  it('stallSignature snapshots counters + ms since progress', () => {
    vi.spyOn(Date, 'now').mockReturnValue(100000);
    const deps = fakeWatchdogDeps();
    expect(stallSignatureWatchdog(deps)).toEqual({
      iterationCount: 3,
      historyLength: 10,
      pendingWrites: 2,
      msSinceProgress: 5000,
    });
  });
});

describe('recoverStuckWatchdog', () => {
  it('terminates pending cards honestly, bumps epoch, clears busy, restamps heartbeat', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Date, 'now').mockReturnValue(200000);
    const deps = fakeWatchdogDeps();
    recoverStuckWatchdog(deps, 'انتهت المهلة');

    expect(deps.setAbortRequested).toHaveBeenCalledWith(true);
    expect(deps.clearFailedWriteAttempts).toHaveBeenCalledOnce();
    // Card with a live UI message flips to error; the card without one is skipped.
    expect(deps.updateToolCall).toHaveBeenCalledTimes(1);
    expect(deps.updateToolCall).toHaveBeenCalledWith('m1', {
      status: 'error',
      resultSummary: 'أُلغيت العملية باسترداد الجلسة (انتهت المهلة) — لم تُنفَّذ',
    });
    // Every pending call still gets its wire tool-result (no dangling tool_call).
    expect(deps.pushToolResultAfterPartner).toHaveBeenCalledTimes(2);
    expect(deps.pushToolResultAfterPartner).toHaveBeenCalledWith(
      'c1',
      expect.stringContaining('أُلغيت العملية باسترداد الجلسة بعد انتهاء مهلة التنفيذ'),
    );
    expect(deps.pushToolResultAfterPartner).toHaveBeenCalledWith(
      'c2',
      expect.stringContaining('أُلغيت العملية باسترداد الجلسة بعد انتهاء مهلة التنفيذ'),
    );
    const updateOrder = vi.mocked(deps.updateToolCall).mock.invocationCallOrder[0];
    const firstPushOrder = vi.mocked(deps.pushToolResultAfterPartner).mock.invocationCallOrder[0];
    expect(updateOrder).toBeLessThan(firstPushOrder);
    expect(deps.clearPendingWriteCalls).toHaveBeenCalledOnce();
    expect(deps.bumpEpoch).toHaveBeenCalledOnce();
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'assistant', kind: 'error', content: 'انتهت المهلة' }),
    );
    expect(deps.setProcessing).toHaveBeenCalledWith(false);
    expect(deps.setLastProgressAt).toHaveBeenCalledWith(200000);
  });

  it('with no pending cards: still stops, bumps, messages, and unblocks the input', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = fakeWatchdogDeps({
      pendingWriteCalls: vi.fn(() => []),
      pendingWritesCount: vi.fn(() => 0),
    });
    recoverStuckWatchdog(deps, 'استرداد');
    expect(deps.updateToolCall).not.toHaveBeenCalled();
    expect(deps.pushToolResultAfterPartner).not.toHaveBeenCalled();
    expect(deps.bumpEpoch).toHaveBeenCalledOnce();
    expect(deps.setProcessing).toHaveBeenCalledWith(false);
  });
});
