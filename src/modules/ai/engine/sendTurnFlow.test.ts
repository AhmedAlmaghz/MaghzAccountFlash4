import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmMessage } from '../types';
import type { LiveCompanyContext } from './systemPrompt';

const mocks = vi.hoisted(() => ({
  runJevPreamble: vi.fn(),
  buildSystemPrompt: vi.fn(),
  planRequest: vi.fn(),
  needsEntityResolution: vi.fn(),
}));

vi.mock('../jev/jevPreamble', () => ({ runJevPreamble: mocks.runJevPreamble }));
vi.mock('./systemPrompt', () => ({ buildSystemPrompt: mocks.buildSystemPrompt }));
vi.mock('./requestPlanner', () => ({
  planRequest: mocks.planRequest,
  renderPlannedSlots: () => null,
}));
vi.mock('../entityResolver', () => ({
  needsEntityResolution: mocks.needsEntityResolution,
}));
vi.mock('./llmParts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./llmParts')>();
  return {
    ...actual,
    trimAttachmentsToBudget: (a: unknown[]) => a,
    buildUserParts: (t: string) => t,
  };
});

import { runSendTurn, type SendTurnDeps } from './sendTurn';

const TEXT = 'سجل فاتورة للعميل أحمد';

function fakeDeps(overrides: Partial<SendTurnDeps> = {}) {
  const state = {
    epochNow: 7,
    history: [{ role: 'system', content: 'old' }] as LlmMessage[],
  };
  const deps: SendTurnDeps = {
    companyId: 'co1',
    userId: 'u1',
    ensureToolsRegistered: vi.fn(),
    isProcessing: () => false,
    hasPendingWrites: () => false,
    ensureCompanyScope: vi.fn(),
    epoch: () => state.epochNow,
    touchProgress: vi.fn(),
    setProcessing: vi.fn(),
    addMessage: vi.fn(() => 'msg-id'),
    getHistory: () => state.history,
    setHistory: (h) => { state.history = h; },
    getVisibleTools: () => [] ,
    activeSkillsForMessage: vi.fn(() => []),
    recordRequest: vi.fn(),
    renderLedger: vi.fn(() => 'LEDGER'),
    fetchLiveContext: vi.fn(async () => ({ tokenBudget: 100000 } as unknown as LiveCompanyContext)),
    loadMemoryBlock: vi.fn(async () => null),
    resolveEntities: vi.fn(async () => []),
    resetCycleState: vi.fn(),
    runLoop: vi.fn(async () => {}),
    ...overrides,
  };
  return { deps, state };
}

const addedMessages = (deps: SendTurnDeps) =>
  vi.mocked(deps.addMessage).mock.calls.map((c) => c[0]);

describe('runSendTurn flow (Phase-14 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runJevPreamble.mockResolvedValue({
      guard: null, route: null, post: null, usage: null, jevUsed: false, attempted: false,
    });
    mocks.buildSystemPrompt.mockReturnValue('SYSTEM-PROMPT');
    mocks.planRequest.mockReturnValue({
      entityRequests: [{ probe: 1 }],
      writeTool: 'sales.create_invoice',
      plan: 'direct',
      missing: [],
    });
    mocks.needsEntityResolution.mockReturnValue(true);
  });

  it('happy path: bubble, preamble, system install, user history turn, cycle reset, runLoop', async () => {
    const { deps, state } = fakeDeps();
    await runSendTurn(deps, TEXT);
    expect(deps.ensureToolsRegistered).toHaveBeenCalledOnce();
    expect(addedMessages(deps)).toHaveLength(1);
    expect(addedMessages(deps)[0]).toEqual(
      expect.objectContaining({ role: 'user', kind: 'text', content: TEXT }),
    );
    expect(deps.recordRequest).toHaveBeenCalledWith(TEXT);
    expect(deps.resolveEntities).toHaveBeenCalledWith([{ probe: 1 }]);
    expect(mocks.buildSystemPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ ledgerBlock: 'LEDGER', memoryBlock: null, tools: [] }),
    );
    expect(state.history[0]).toEqual({ role: 'system', content: 'SYSTEM-PROMPT' });
    expect(state.history[1]?.role).toBe('user');
    expect(deps.resetCycleState).toHaveBeenCalledWith({
      tokenBudget: 100000,
      plannedWriteTool: 'sales.create_invoice',
    });
    expect(deps.runLoop).toHaveBeenCalledOnce();
    expect(vi.mocked(deps.setProcessing).mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  it('already processing: tools ensured, then pure no-op', async () => {
    const { deps } = fakeDeps({ isProcessing: () => true });
    await runSendTurn(deps, TEXT);
    expect(deps.ensureToolsRegistered).toHaveBeenCalledOnce();
    expect(deps.setProcessing).not.toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.runLoop).not.toHaveBeenCalled();
  });

  it('pending write cards: loud block, loop never starts, no state change', async () => {
    const { deps, state } = fakeDeps({ hasPendingWrites: () => true });
    await runSendTurn(deps, TEXT);
    expect(addedMessages(deps)).toHaveLength(1);
    expect(addedMessages(deps)[0].content).toContain('بانتظار تأكيدك');
    expect(deps.setProcessing).not.toHaveBeenCalled();
    expect(deps.runLoop).not.toHaveBeenCalled();
    expect(state.history).toHaveLength(1);
  });

  it('guard block: turn ends before history user turn and cycle reset', async () => {
    mocks.runJevPreamble.mockResolvedValue({
      guard: { action: 'block', injectionScore: 0.95 }, route: null, post: null,
      usage: null, jevUsed: true, attempted: true,
    });
    const { deps, state } = fakeDeps();
    await runSendTurn(deps, TEXT);
    expect(deps.runLoop).not.toHaveBeenCalled();
    expect(deps.resetCycleState).not.toHaveBeenCalled();
    expect(state.history).toHaveLength(1); // system only — no user turn pushed
    const blockMsg = addedMessages(deps).find((m) => m.kind === 'error');
    expect(blockMsg?.content).toContain('تم حظر الرسالة');
  });

  it('guard review: advisory chip posted, turn continues to runLoop', async () => {
    mocks.runJevPreamble.mockResolvedValue({
      guard: { action: 'review', injectionScore: 0.5 }, route: null, post: null,
      usage: null, jevUsed: true, attempted: true,
    });
    const { deps } = fakeDeps();
    await runSendTurn(deps, TEXT);
    expect(deps.runLoop).toHaveBeenCalledOnce();
    const chip = addedMessages(deps).find((m) => String(m.content).includes('تنبيه حراسة'));
    expect(chip?.content).toContain('0.50');
  });

  it('Phase-42 preamble: post stamp raised and route parked when deterministic missed', async () => {
    const route = { choice: 'sales', confidence: 0.9, probabilities: { sales: 0.9 } };
    mocks.runJevPreamble.mockResolvedValue({
      guard: null,
      route,
      post: { postRequested: true, confidence: 0.88, negationScore: 0.04 },
      usage: null, jevUsed: true, attempted: true,
    });
    const setPostRequested = vi.fn();
    const storePreambleRoute = vi.fn();
    const { deps } = fakeDeps({
      initialPostRequested: false,
      setPostRequested,
      storePreambleRoute,
    });
    await runSendTurn(deps, TEXT);
    expect(mocks.runJevPreamble).toHaveBeenCalledWith('co1', TEXT, {
      guard: true, router: true, postIntent: true,
    });
    expect(setPostRequested).toHaveBeenCalledWith(true);
    expect(storePreambleRoute).toHaveBeenCalledWith(route);
    expect(deps.runLoop).toHaveBeenCalledOnce();
  });

  it('Phase-42 preamble: deterministic post stamp skips post questions entirely', async () => {
    const setPostRequested = vi.fn();
    const { deps } = fakeDeps({
      initialPostRequested: true,
      setPostRequested,
      storePreambleRoute: vi.fn(),
    });
    await runSendTurn(deps, TEXT);
    expect(mocks.runJevPreamble).toHaveBeenCalledWith('co1', TEXT, {
      guard: true, router: true, postIntent: false,
    });
    expect(setPostRequested).not.toHaveBeenCalled();
  });

  it('epoch bumped during preamble: late send writes nothing, finally leaves newer cycle flag alone', async () => {
    const { deps, state } = fakeDeps();
    deps.fetchLiveContext = vi.fn(async () => {
      state.epochNow = 99; // reset/recoverStuck landed mid-preamble
      return { tokenBudget: 5 } as unknown as LiveCompanyContext;
    });
    await runSendTurn(deps, TEXT);
    expect(deps.runLoop).not.toHaveBeenCalled();
    expect(deps.resetCycleState).not.toHaveBeenCalled();
    expect(state.history[0]?.content).toBe('old'); // system prompt never installed
    expect(vi.mocked(deps.setProcessing).mock.calls.map((c) => c[0])).toEqual([true]);
  });

  it('filler text (no search needed): entity resolution skipped entirely', async () => {
    mocks.needsEntityResolution.mockReturnValue(false);
    const { deps } = fakeDeps();
    await runSendTurn(deps, 'استمر');
    expect(deps.resolveEntities).not.toHaveBeenCalled();
    expect(deps.runLoop).toHaveBeenCalledOnce();
  });

  it('runLoop rejection surfaces an honest error bubble and clears busy flag', async () => {
    const { deps } = fakeDeps({
      runLoop: vi.fn(async () => { throw new Error('provider down'); }),
    });
    await runSendTurn(deps, TEXT);
    const err = addedMessages(deps).find((m) => m.kind === 'error');
    expect(err?.content).toBe('provider down');
    expect(vi.mocked(deps.setProcessing).mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  it('attachments ride the optimistic bubble as metadata', async () => {
    const { deps } = fakeDeps();
    await runSendTurn(deps, TEXT, [{ meta: { name: 'a.pdf' } } as never]);
    const bubble = addedMessages(deps)[0] as { attachments?: unknown[] };
    expect(bubble.attachments).toEqual([{ name: 'a.pdf' }]);
    expect(deps.runLoop).toHaveBeenCalledOnce();
  });
});
