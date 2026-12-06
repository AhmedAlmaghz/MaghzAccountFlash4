import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatMessage, LlmMessage } from '../types';
import type { LiveCompanyContext } from './systemPrompt';
import type { TaskLedger } from './taskLedger';

const mocks = vi.hoisted(() => ({
  getBatch: vi.fn(),
  buildSystemPrompt: vi.fn(),
}));

vi.mock('../api/batch', () => ({ getBatch: mocks.getBatch }));
vi.mock('./systemPrompt', () => ({ buildSystemPrompt: mocks.buildSystemPrompt }));

import {
  restoreSessionHistory,
  aggregateRecentUserText,
  collectPersistedBatchIds,
  type SessionRestoreDeps,
} from './sessionRestore';

const cm = (over: Record<string, unknown> = {}) =>
  ({
    id: 'm1', createdAt: 0, role: 'user', kind: 'text', content: '', ...over,
  }) as unknown as ChatMessage;

function fakeDeps(overrides: Partial<SessionRestoreDeps> = {}) {
  const state = {
    epochNow: 7,
    history: [] as LlmMessage[],
    scoped: null as string | null,
  };
  const ledger = {
    clear: vi.fn(),
    rebuildFromMessages: vi.fn(),
    render: vi.fn(() => 'LEDGER'),
    recordFromBatchDetail: vi.fn(),
    registerCompletedKeys: vi.fn(),
  };
  const deps: SessionRestoreDeps = {
    companyId: 'co1',
    userId: 'u1',
    epoch: () => state.epochNow,
    ledger: ledger as unknown as TaskLedger,
    getVisibleTools: () => [],
    activeSkillsForMessage: vi.fn(() => []),
    peekLiveContext: vi.fn(() => ({ vatRate: 0.15 }) as unknown as LiveCompanyContext),
    fetchLiveContext: vi.fn(
      async () => ({ vatRate: 0.15, fresh: true }) as unknown as LiveCompanyContext,
    ),
    loadMemoryBlock: vi.fn(async () => 'MEMORY'),
    getHistory: () => state.history,
    setHistory: (h) => { state.history = h; },
    setScopedCompanyId: vi.fn((id: string | null) => { state.scoped = id; }),
    ...overrides,
  };
  return { deps, state, ledger };
}

const batchCard = (batchId: string) =>
  cm({
    role: 'assistant',
    kind: 'tool',
    content: '',
    toolCall: {
      callId: `c-${batchId}`, toolName: 'ai.enqueue_batch', label: 'دفعة',
      args: {}, status: 'success', dangerLevel: 'write', batchId,
    },
  });

describe('pure restore helpers', () => {
  it('aggregateRecentUserText: last 3 user text turns only', () => {
    const msgs = [
      cm({ content: 'أ' }),
      cm({ role: 'assistant', content: 'رد' }),
      cm({ content: 'ب' }),
      cm({ kind: 'tool', content: 'مرفق' }),
      cm({ content: 'ج' }),
      cm({ content: 'د' }),
    ];
    expect(aggregateRecentUserText(msgs)).toBe('ب ج د');
  });

  it('collectPersistedBatchIds: enqueue_batch ids only, non-empty strings', () => {
    const msgs = [
      batchCard('b1'),
      cm({ role: 'assistant', kind: 'text', content: 'عادي' }),
      cm({ toolCall: { toolName: 'ai.enqueue_batch', batchId: '' } }),
      cm({ toolCall: { toolName: 'sales.create_invoice', batchId: 'bx' } }),
      batchCard('b2'),
      null as unknown as ChatMessage,
    ];
    expect(collectPersistedBatchIds(msgs)).toEqual(['b1', 'b2']);
  });
});

describe('restoreSessionHistory flow (Phase-16 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildSystemPrompt.mockReturnValue('PROMPT');
    mocks.getBatch.mockResolvedValue({ success: false, data: null });
  });

  it('happy path without batches: ledger rebuilt, history installed+refreshed, scope pinned', async () => {
    let n = 0;
    mocks.buildSystemPrompt.mockImplementation(() => `P${++n}`);
    const { deps, state, ledger } = fakeDeps();
    const msgs = [
      cm({ content: 'مرحبا' }),
      cm({ role: 'assistant', content: 'أهلا بك' }),
    ];
    await restoreSessionHistory(deps, msgs);
    expect(ledger.clear).toHaveBeenCalledOnce();
    expect(ledger.rebuildFromMessages).toHaveBeenCalledWith(msgs);
    expect(deps.activeSkillsForMessage).toHaveBeenCalledWith('مرحبا');
    expect(state.scoped).toBe('co1');
    expect(mocks.getBatch).not.toHaveBeenCalled();
    expect(state.history[0]?.role).toBe('system');
    expect(state.history[0]?.content).toBe('P2'); // refreshed with memory+fresh live
    expect(state.history.map((m) => m.role)).toContain('user');
    expect(state.history.map((m) => m.role)).toContain('assistant');
    const secondCall = mocks.buildSystemPrompt.mock.calls[1][0];
    expect(secondCall.memoryBlock).toBe('MEMORY');
    expect(secondCall.liveContext).toEqual(expect.objectContaining({ fresh: true }));
  });

  it('batch cards hydrate concurrently; a failing read never blocks restore', async () => {
    const detail = {
      batchId: 'b1', status: 'partial',
      items: [
        { seq: 0, toolName: 'sales.create_invoice', label: null, args: { id: 1 }, status: 'done', attempts: 1, lastError: null, errorCode: null },
        { seq: 1, toolName: 'sales.create_invoice', label: null, args: { id: 2 }, status: 'failed', attempts: 1, lastError: 'x', errorCode: null },
      ],
    };
    mocks.getBatch.mockImplementation(async (batchId: string) => {
      if (batchId === 'b1') return { success: true, data: detail };
      throw new Error('db down');
    });
    const { deps, ledger } = fakeDeps();
    await restoreSessionHistory(deps, [batchCard('b1'), batchCard('b2')]);
    expect(mocks.getBatch).toHaveBeenCalledWith('b1', { companyId: 'co1', userId: 'u1' });
    expect(ledger.recordFromBatchDetail).toHaveBeenCalledWith(detail);
    expect(ledger.registerCompletedKeys).toHaveBeenCalledOnce();
    const keys = ledger.registerCompletedKeys.mock.calls[0][0] as string[];
    expect(keys).toHaveLength(1); // done items only — failed stays re-creatable
    expect(mocks.buildSystemPrompt).toHaveBeenCalledTimes(2); // refresh still ran
  });

  it('hydration is capped at 10 concurrent reads', async () => {
    const { deps } = fakeDeps();
    const msgs = Array.from({ length: 12 }, (_, i) => batchCard(`b${i}`));
    await restoreSessionHistory(deps, msgs);
    expect(mocks.getBatch).toHaveBeenCalledTimes(10);
  });

  it('epoch bumped during hydration: restore aborts before memory refresh', async () => {
    const { deps, state } = fakeDeps();
    let n = 0;
    mocks.buildSystemPrompt.mockImplementation(() => `P${++n}`);
    mocks.getBatch.mockImplementation(async () => {
      state.epochNow = 99;
      return { success: true, data: { batchId: 'b1', items: [] } };
    });
    await restoreSessionHistory(deps, [batchCard('b1')]);
    expect(mocks.buildSystemPrompt).toHaveBeenCalledTimes(1);
    expect(deps.loadMemoryBlock).not.toHaveBeenCalled();
    expect(state.history[0]?.content).toBe('P1');
  });

  it('epoch bumped during memory/live fetch: history[0] left untouched', async () => {
    const { deps, state } = fakeDeps();
    let n = 0;
    mocks.buildSystemPrompt.mockImplementation(() => `P${++n}`);
    deps.fetchLiveContext = vi.fn(async () => {
      state.epochNow = 99;
      return { fresh: true } as unknown as LiveCompanyContext;
    });
    await restoreSessionHistory(deps, [cm({ content: 'سؤال' })]);
    expect(deps.loadMemoryBlock).toHaveBeenCalledOnce();
    expect(mocks.buildSystemPrompt).toHaveBeenCalledTimes(1);
    expect(state.history[0]?.content).toBe('P1');
  });

  it('memory read failing degrades to null block, restore completes', async () => {
    const { deps } = fakeDeps({
      loadMemoryBlock: vi.fn(async () => { throw new Error('store corrupt'); }),
    });
    await restoreSessionHistory(deps, [cm({ content: 'سؤال' })]);
    expect(mocks.buildSystemPrompt).toHaveBeenCalledTimes(2);
    expect(mocks.buildSystemPrompt.mock.calls[1][0].memoryBlock).toBeNull();
  });

  it('empty session: system-only history, scope pinned, no batch reads', async () => {
    const { deps, state } = fakeDeps();
    await restoreSessionHistory(deps, []);
    expect(state.history).toHaveLength(1);
    expect(state.history[0]?.role).toBe('system');
    expect(state.scoped).toBe('co1');
    expect(mocks.getBatch).not.toHaveBeenCalled();
  });
});
