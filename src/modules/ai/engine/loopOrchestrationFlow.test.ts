import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TokenUsage } from './usageMeter';
import { MAX_ITERATIONS } from './runLoop';
import { runLoopStage, type LoopOrchestrationDeps } from './loopOrchestration';

const finalOutcome = () => ({
  outcome: 'responded',
  response: { success: true, data: { content: 'جواب نهائي', toolCalls: [] } },
  streamingId: 'ph-1',
  streamedContent: false,
});
const toolsOutcome = () => ({
  outcome: 'responded',
  response: {
    success: true,
    data: { content: '', toolCalls: [{ id: 'c1', name: 'read.balance', arguments: {} }] },
  },
  streamingId: null,
  streamedContent: false,
});
const failOutcome = (error: string) => ({
  outcome: 'responded',
  response: { success: false, error },
  streamingId: null,
  streamedContent: false,
});

function fakeDeps(overrides: Partial<LoopOrchestrationDeps> = {}) {
  const state = {
    epochNow: 7,
    iterations: 0,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 } as TokenUsage,
    budget: null as number | null,
  };
  const deps: LoopOrchestrationDeps = {
    epoch: () => state.epochNow,
    consumeAbort: vi.fn(() => false),
    iterationCount: () => state.iterations,
    incrementIteration: vi.fn(() => { state.iterations++; }),
    decrementIteration: vi.fn(() => { state.iterations--; }),
    sessionUsage: () => state.usage,
    sessionTokenBudget: () => state.budget,
    touchProgress: vi.fn(),
    routeCycleTools: vi.fn(async () => []),
    drainStreaming: vi.fn(async () => finalOutcome()),
    recordAssistantTurn: vi.fn(),
    finalizeText: vi.fn(async () => {}),
    runToolCalls: vi.fn(async () => true),
    addMessage: vi.fn(() => 'm'),
    sleep: vi.fn(async () => {}),
    ...overrides,
  };
  return { deps, state };
}

const addedContents = (deps: LoopOrchestrationDeps) =>
  vi.mocked(deps.addMessage).mock.calls.map((c) => String(c[0].content ?? ''));

describe('runLoopStage flow (Phase-21 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('final text: records once, finalizes, returns — one iteration consumed', async () => {
    const { deps, state } = fakeDeps();
    await runLoopStage(deps);
    expect(deps.recordAssistantTurn).toHaveBeenCalledOnce();
    expect(deps.recordAssistantTurn.mock.calls[0][1]).toBe('ph-1');
    expect(deps.finalizeText).toHaveBeenCalledOnce();
    expect(deps.runToolCalls).not.toHaveBeenCalled();
    expect(state.iterations).toBe(1);
  });

  it('tool calls continue: reads run, loop cycles, second round finalizes', async () => {
    const { deps, state } = fakeDeps();
    deps.drainStreaming = vi.fn()
      .mockResolvedValueOnce(toolsOutcome())
      .mockResolvedValue(finalOutcome());
    await runLoopStage(deps);
    expect(deps.runToolCalls).toHaveBeenCalledOnce();
    expect(deps.drainStreaming).toHaveBeenCalledTimes(2);
    expect(deps.finalizeText).toHaveBeenCalledOnce();
    expect(state.iterations).toBe(2);
  });

  it('runToolCalls false stops the loop without finalizing', async () => {
    const { deps } = fakeDeps({ runToolCalls: vi.fn(async () => false) });
    deps.drainStreaming = vi.fn(async () => toolsOutcome());
    await runLoopStage(deps);
    expect(deps.finalizeText).not.toHaveBeenCalled();
    expect(deps.drainStreaming).toHaveBeenCalledTimes(1);
  });

  it('stop pressed between iterations: stopped notice, provider never called', async () => {
    const { deps, state } = fakeDeps({ consumeAbort: vi.fn(() => true) });
    await runLoopStage(deps);
    expect(addedContents(deps).some((c) => c.includes('أوقفت التنفيذ بطلبك'))).toBe(true);
    expect(deps.routeCycleTools).not.toHaveBeenCalled();
    expect(deps.drainStreaming).not.toHaveBeenCalled();
    expect(state.iterations).toBe(0);
  });

  it('stream stopped outcome: loop returns immediately, nothing recorded', async () => {
    const { deps } = fakeDeps({
      drainStreaming: vi.fn(async () => ({ outcome: 'stopped' })),
    });
    await runLoopStage(deps);
    expect(deps.recordAssistantTurn).not.toHaveBeenCalled();
    expect(deps.finalizeText).not.toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('budget exceeded: stops BEFORE the provider call with an honest bubble', async () => {
    const { deps, state } = fakeDeps();
    state.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 150, calls: 1 };
    state.budget = 100;
    await runLoopStage(deps);
    expect(deps.routeCycleTools).not.toHaveBeenCalled();
    expect(deps.drainStreaming).not.toHaveBeenCalled();
    expect(addedContents(deps).some((c) => c.includes('تجاوزت هذه الجلسة ميزانية'))).toBe(true);
    expect(state.iterations).toBe(0);
  });

  it('transient 429: one 15s backoff retry, iteration refunded, then success finalizes', async () => {
    const { deps, state } = fakeDeps();
    deps.drainStreaming = vi.fn()
      .mockResolvedValueOnce(failOutcome('HTTP 429 Too Many Requests'))
      .mockResolvedValue(finalOutcome());
    await runLoopStage(deps);
    expect(deps.sleep).toHaveBeenCalledWith(15000);
    expect(addedContents(deps).some((c) => c.includes('ازدحام مؤقت لدى المزوّد'))).toBe(true);
    expect(deps.recordAssistantTurn).toHaveBeenCalledOnce(); // failed round never recorded
    expect(deps.finalizeText).toHaveBeenCalledOnce();
    expect(state.iterations).toBe(1); // inc -> refund -> inc
  });

  it('transient twice: second failure surfaces the raw error, no second retry', async () => {
    const { deps } = fakeDeps({
      drainStreaming: vi.fn(async () => failOutcome('HTTP 429 Too Many Requests')),
    });
    await runLoopStage(deps);
    expect(deps.sleep).toHaveBeenCalledOnce();
    expect(deps.drainStreaming).toHaveBeenCalledTimes(2);
    expect(addedContents(deps)).toContain('HTTP 429 Too Many Requests');
    expect(deps.finalizeText).not.toHaveBeenCalled();
  });

  it('non-transient failure fails fast: no sleep, exactly one attempt', async () => {
    const { deps } = fakeDeps({
      drainStreaming: vi.fn(async () => failOutcome('401 Unauthorized')),
    });
    await runLoopStage(deps);
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(deps.drainStreaming).toHaveBeenCalledTimes(1);
    expect(addedContents(deps)).toContain('401 Unauthorized');
  });

  it('epoch abort while provider in flight: late response dropped unrecorded', async () => {
    const { deps, state } = fakeDeps();
    deps.drainStreaming = vi.fn(async () => {
      state.epochNow = 99; // watchdog recovery landed mid-flight
      return finalOutcome();
    });
    await runLoopStage(deps);
    expect(deps.recordAssistantTurn).not.toHaveBeenCalled();
    expect(deps.finalizeText).not.toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('iteration cap: honest batch-aware notice after the last permitted cycle', async () => {
    const { deps, state } = fakeDeps({
      drainStreaming: vi.fn(async () => toolsOutcome()),
    });
    state.iterations = MAX_ITERATIONS - 1;
    await runLoopStage(deps);
    expect(deps.drainStreaming).toHaveBeenCalledTimes(1);
    const contents = addedContents(deps);
    expect(contents.some((c) => c.includes('توقفت خطوات الرد بعد الحد الأقصى لخطوات التنفيذ'))).toBe(true);
    expect(contents.some((c) => c.includes('ما زالت تعمل خلفياً'))).toBe(false);
  });
});
