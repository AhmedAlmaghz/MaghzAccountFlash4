import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmCompletionData, LlmMessage, ToolContext } from '../types';
import type { TaskLedger } from './taskLedger';

const mocks = vi.hoisted(() => ({
  executeToolCall: vi.fn(),
  resolveTool: vi.fn(),
  checkJevPostingTool: vi.fn(),
  resolveArgsForCard: vi.fn(),
}));

vi.mock('./toolExecutor', () => ({
  executeToolCall: mocks.executeToolCall,
  resolveTool: mocks.resolveTool,
}));
vi.mock('../jev/jevPostingGuard', () => ({
  checkJevPostingTool: mocks.checkJevPostingTool,
  isPostingGuardBlocked: (r: { verdict?: string } | null | undefined) => r?.verdict === 'block',
  postingBadge: (r: { badge?: unknown } | null | undefined) =>
    typeof r?.badge === 'string' ? r.badge : '',
}));
vi.mock('./cardResolvers', () => ({ resolveArgsForCard: mocks.resolveArgsForCard }));

import { runToolCallsStage, type ToolCallsDeps } from './runToolCalls';
import { readAttemptKey } from './confirmations';

const READ_DEF = { name: 'read.balance', dangerLevel: 'read', labelAr: 'الرصيد' };
const WRITE_DEF = {
  name: 'sales.create_invoice',
  // Phase-24: the confirmable-write fixture is a DRAFT create (the real
  // tool is dangerLevel 'write'); 'post' fixtures belong to postGateFlow.
  dangerLevel: 'write',
  labelAr: 'فاتورة بيع',
  summarizeArgs: async () => 'ملخص فاتورة',
};
const FIND_DEF = { name: 'app.find_tools', dangerLevel: 'read', labelAr: 'بحث أدوات' };

const tc = (over: Record<string, unknown> = {}) =>
  ({ id: 'c1', name: 'read.balance', arguments: {}, ...over }) as unknown as LlmCompletionData['toolCalls'][number];

function fakeDeps(overrides: Partial<ToolCallsDeps> = {}) {
  const state = {
    epochNow: 7,
    history: [] as LlmMessage[],
    zero: 0,
  };
  const ledger = { hasCompletedKey: vi.fn(() => false) };
  const deps: ToolCallsDeps = {
    companyId: 'co1',
    ctx: {} as unknown as ToolContext,
    currentEpoch: () => state.epochNow,
    touchProgress: vi.fn(),
    advertiseToolName: vi.fn(),
    getReadCacheEntry: vi.fn(() => undefined),
    setReadCacheEntry: vi.fn(),
    writeCounter: vi.fn(() => 0),
    addZeroResultSearches: vi.fn((n: number) => { state.zero += n; return state.zero; }),
    pushHistory: vi.fn((m: LlmMessage) => { state.history.push(m); }),
    pushToolResultAfterPartner: vi.fn(),
    addMessage: vi.fn(() => 'msg-1'),
    updateToolCall: vi.fn(),
    failedWriteAttemptCount: vi.fn(() => 0),
    registerFailedWriteAttempt: vi.fn(),
    clearPendingWriteCalls: vi.fn(),
    pushPendingWriteCall: vi.fn(),
    ledger: ledger as unknown as TaskLedger,
    ...overrides,
  };
  return { deps, state, ledger };
}

describe('runToolCallsStage flow (Phase-20 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveTool.mockImplementation((name: string) =>
      name === 'read.balance' ? READ_DEF
        : name === 'sales.create_invoice' ? WRITE_DEF
          : name === 'app.find_tools' ? FIND_DEF
            : undefined);
    mocks.executeToolCall.mockResolvedValue({ ok: true, result: { balance: 100 } });
    mocks.checkJevPostingTool.mockResolvedValue({
      result: { verdict: 'safe', reason: '', badge: '' },
    });
    mocks.resolveArgsForCard.mockResolvedValue([]);
  });

  it('read success: executes silently, cards the result, loop continues', async () => {
    const { deps, state } = fakeDeps();
    const cont = await runToolCallsStage(deps, [tc()], 7);
    expect(cont).toBe(true);
    expect(mocks.executeToolCall).toHaveBeenCalledWith('read.balance', {}, expect.anything());
    expect(deps.advertiseToolName).toHaveBeenCalledWith('read.balance');
    // Pre-set (loop guard) + post-store of the compacted result text (replay cache).
    expect(deps.setReadCacheEntry).toHaveBeenCalledTimes(2);
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'tool',
        toolCall: expect.objectContaining({ toolName: 'read.balance', status: 'success', dangerLevel: 'read' }),
      }),
    );
    expect(state.history[0]?.role).toBe('tool');
    expect(state.history[0]?.tool_call_id).toBe('c1');
    expect(String(state.history[0]?.content)).not.toContain('كررت نفس الاستدعاء');
  });

  it('unknown tool name fails closed to a confirmation card (never executes unattended)', async () => {
    const { deps } = fakeDeps();
    const cont = await runToolCallsStage(deps, [tc({ name: 'ghost.tool' })], 7);
    expect(cont).toBe(false);
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    expect(mocks.checkJevPostingTool.mock.calls[0][1]).toBe('ghost.tool');
    expect(deps.pushPendingWriteCall).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'ghost.tool', status: 'pending-confirmation', dangerLevel: 'write',
      }),
    );
  });

  it('identical read with no intervening write: replays the stored result instead of re-execution (2026-12-15 loop fix)', async () => {
    const { deps, state } = fakeDeps({
      getReadCacheEntry: vi.fn(() => ({ sinceWrite: 5 })),
      writeCounter: vi.fn(() => 5),
    });
    const cont = await runToolCallsStage(deps, [tc()], 7);
    expect(cont).toBe(true);
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    expect(String(state.history[0]?.content)).toContain('كررت نفس الاستدعاء');
    expect(String(state.history[0]?.content)).toContain('نتيجته المخزّنة');
    // Replay is a SUCCESS card (the data is valid) — an error card taught
    // weak models to retry the same call forever.
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCall: expect.objectContaining({ status: 'success' }),
      }),
    );
  });

  it('identical read with stored text: replays the data and escalates the directive on repeat', async () => {
    const { deps, state } = fakeDeps({
      getReadCacheEntry: vi.fn(() => ({ sinceWrite: 5, resultText: 'بيانات الصنف السابقة كاملة', dupCount: 1 })),
      writeCounter: vi.fn(() => 5),
    });
    const cont = await runToolCallsStage(deps, [tc()], 7);
    expect(cont).toBe(true);
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    const content = String(state.history[0]?.content);
    expect(content).toContain('بيانات الصنف السابقة كاملة');
    expect(content).toContain('⛔ كررت نفس الاستدعاء 2 مرات');
    expect(deps.setReadCacheEntry).toHaveBeenCalledWith(expect.any(String), 5, 'بيانات الصنف السابقة كاملة', 2);
  });

  it('third identical replay trips the circuit breaker: loop stops for finalization', async () => {
    const { deps, state } = fakeDeps({
      getReadCacheEntry: vi.fn(() => ({ sinceWrite: 5, resultText: 'بيانات سابقة', dupCount: 2 })),
      writeCounter: vi.fn(() => 5),
    });
    const cont = await runToolCallsStage(deps, [tc()], 7);
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    expect(String(state.history[0]?.content)).toContain('بيانات سابقة');
    expect(cont).toBe(false);
  });

  it('readAttemptKey ignores limit-only variation but keeps page (2026-12-15 evasion fix)', () => {
    expect(readAttemptKey('inventory.get_products', { search: 'تمر', limit: 10 }))
      .toBe(readAttemptKey('inventory.get_products', { search: 'تمر' }));
    expect(readAttemptKey('inventory.get_products', { search: 'تمر', page: 1 }))
      .not.toBe(readAttemptKey('inventory.get_products', { search: 'تمر', page: 2 }));
  });

  it('same read after a successful write (counter moved): executes again', async () => {
    const { deps } = fakeDeps({
      getReadCacheEntry: vi.fn(() => ({ sinceWrite: 5 })),
      writeCounter: vi.fn(() => 6),
    });
    await runToolCallsStage(deps, [tc()], 7);
    expect(mocks.executeToolCall).toHaveBeenCalledOnce();
    expect(deps.setReadCacheEntry).toHaveBeenCalledWith(expect.any(String), 6);
  });

  it('third empty search in a stretch: forced stop-searching nudge rides the result', async () => {
    mocks.executeToolCall.mockResolvedValue({
      ok: true,
      result: { content: '❌ لا توجد نتائج مطابقة' },
    });
    const { deps, state } = fakeDeps();
    state.zero = 2;
    await runToolCallsStage(deps, [tc()], 7);
    expect(deps.addZeroResultSearches).toHaveBeenCalledWith(1);
    expect(String(state.history[0]?.content)).toContain('توقفت عدة عمليات بحث بلا نتائج');
  });

  it('write confirmable: pending card minted with summary + thought signature, enrichment lands', async () => {
    mocks.resolveArgsForCard.mockResolvedValue(['label-x']);
    const { deps } = fakeDeps();
    const cont = await runToolCallsStage(
      deps,
      [tc({
        name: 'sales.create_invoice',
        arguments: { customer: 'أحمد' },
        function: { thought_signature: 'sig-9' },
      })],
      7,
    );
    expect(cont).toBe(false);
    expect(deps.pushPendingWriteCall).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'sales.create_invoice',
        status: 'pending-confirmation',
        dangerLevel: 'write',
        argsSummary: 'ملخص فاتورة',
        thoughtSignature: 'sig-9',
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.updateToolCall).toHaveBeenCalledWith('msg-1', {
      argsSummary: 'ملخص فاتورة — label-x',
    });
  });

  it('identical-retry exhausted: honest error, no card, posting check never runs', async () => {
    const { deps } = fakeDeps({ failedWriteAttemptCount: vi.fn(() => 99) });
    const cont = await runToolCallsStage(
      deps,
      [tc({ name: 'sales.create_invoice' })],
      7,
    );
    expect(cont).toBe(false);
    expect(deps.pushToolResultAfterPartner).toHaveBeenCalledWith(
      'c1',
      expect.stringContaining('توقف تلقائي'),
    );
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', content: expect.stringContaining('توقف تلقائي') }),
    );
    expect(mocks.checkJevPostingTool).not.toHaveBeenCalled();
    expect(deps.pushPendingWriteCall).not.toHaveBeenCalled();
  });

  it('session duplicate: refused before any card (no duplicate document minted)', async () => {
    const { deps, ledger } = fakeDeps();
    ledger.hasCompletedKey.mockReturnValue(true);
    const cont = await runToolCallsStage(
      deps,
      [tc({ name: 'sales.create_invoice' })],
      7,
    );
    expect(cont).toBe(false);
    expect(ledger.hasCompletedKey).toHaveBeenCalledOnce();
    expect(deps.pushToolResultAfterPartner).toHaveBeenCalledWith(
      'c1',
      expect.stringContaining('نُفذت هذه العملية فعلاً'),
    );
    expect(mocks.checkJevPostingTool).not.toHaveBeenCalled();
    expect(deps.pushPendingWriteCall).not.toHaveBeenCalled();
  });

  it('posting guard block at card time: error card, attempt registered, no pending card', async () => {
    mocks.checkJevPostingTool.mockResolvedValue({
      result: { verdict: 'block', reason: 'فترة مقفلة', badge: '⛔ JEV' },
    });
    const { deps } = fakeDeps();
    const cont = await runToolCallsStage(
      deps,
      [tc({ name: 'sales.create_invoice' })],
      7,
    );
    expect(cont).toBe(false);
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'tool',
        toolCall: expect.objectContaining({
          status: 'error',
          resultSummary: 'تم منع التنفيذ بواسطة JEV: فترة مقفلة',
        }),
      }),
    );
    const card = vi.mocked(deps.addMessage).mock.calls[0][0] as { toolCall?: { argsSummary?: string } };
    expect(card.toolCall?.argsSummary).toContain('⛔');
    expect(deps.registerFailedWriteAttempt).toHaveBeenCalledOnce();
    expect(deps.pushPendingWriteCall).not.toHaveBeenCalled();
  });

  it('epoch abort after reads resolve: nothing is recorded, loop stops', async () => {
    const { deps, state } = fakeDeps();
    mocks.executeToolCall.mockImplementation(async () => {
      state.epochNow = 99;
      return { ok: true, result: { balance: 1 } };
    });
    const cont = await runToolCallsStage(deps, [tc()], 7);
    expect(cont).toBe(false);
    expect(deps.pushHistory).not.toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('app.find_tools discovery: known discovered names join adaptive expansion, unknown skipped', async () => {
    mocks.executeToolCall.mockResolvedValue({
      ok: true,
      result: { toolNames: ['sales.create_invoice', 'ghost.tool'] },
    });
    const { deps } = fakeDeps();
    await runToolCallsStage(deps, [tc({ name: 'app.find_tools' })], 7);
    const advertised = vi.mocked(deps.advertiseToolName).mock.calls.map((c) => c[0]);
    expect(advertised).toContain('app.find_tools');
    expect(advertised).toContain('sales.create_invoice');
    expect(advertised).not.toContain('ghost.tool');
  });
});

describe('runToolCallsStage — limit escalation & resume preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveTool.mockImplementation((name: string) =>
      name === 'read.balance' ? READ_DEF : undefined);
    mocks.executeToolCall.mockResolvedValue({ ok: true, result: { matches: [{ id: 'x' }], hasMore: true } });
  });

  it('a truncated cached read re-executes when the model raises limit (instead of replaying the small sample)', async () => {
    const { deps, state } = fakeDeps({
      getReadCacheEntry: vi.fn(() => ({
        sinceWrite: 0,
        resultText: '{"hasMore":true,"items":[{"id":"a"}]}',
        dupCount: 0,
      })),
      writeCounter: vi.fn(() => 0),
    });
    const cont = await runToolCallsStage(deps, [tc({ arguments: { limit: 100 } })], 7);
    expect(cont).toBe(true);
    expect(mocks.executeToolCall).toHaveBeenCalledWith('read.balance', { limit: 100 }, expect.anything());
    expect(String(state.history[0]?.content)).not.toContain('كررت نفس الاستدعاء');
  });

  it('a non-truncated cached read still replays (no extra DB hit)', async () => {
    const { deps } = fakeDeps({
      getReadCacheEntry: vi.fn(() => ({ sinceWrite: 0, resultText: '{"items":[{"id":"a"}]}', dupCount: 0 })),
      writeCounter: vi.fn(() => 0),
    });
    await runToolCallsStage(deps, [tc({ arguments: { limit: 100 } })], 7);
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
  });
});
