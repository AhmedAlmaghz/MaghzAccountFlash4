import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmCompletionData, LlmMessage } from '../types';
import type { TaskLedger } from './taskLedger';
import type { RawUsage } from './usageMeter';

const mocks = vi.hoisted(() => ({
  evaluateGuards: vi.fn(),
  evaluateJevClaims: vi.fn(),
  jevGuardCheck: vi.fn(),
  persistUsageLog: vi.fn(),
}));

vi.mock('./claims', () => ({
  evaluateFinalTextGuards: mocks.evaluateGuards,
  evaluateJevClaimScores: mocks.evaluateJevClaims,
  stripImitationToolBlocks: (s: string) => s.replace(/\[TOOL_RESULT:[^\]]*\]/g, ''),
  buildFabricationCorrectionMessage: (extra?: string) => `CORRECTION:${extra ?? ''}`,
}));
vi.mock('../jev/jevGuard', () => ({ jevGuardCheck: mocks.jevGuardCheck }));
vi.mock('./usageLog', () => ({ persistUsageLog: mocks.persistUsageLog }));

import { recordAssistantTurn, finalizeText, type TurnFinalizeDeps } from './turnFinalize';

const d = (over: Record<string, unknown> = {}) =>
  ({ content: 'نص الرد', toolCalls: [], ...over }) as unknown as LlmCompletionData;

function fakeDeps(overrides: Partial<TurnFinalizeDeps> = {}) {
  const state = { history: [] as LlmMessage[] };
  const ledger = { getFailedTaskNames: vi.fn(() => ['مهمة فاشلة']) };
  const deps: TurnFinalizeDeps = {
    companyId: 'co1',
    userId: 'u1',
    windowedHistory: () => state.history,
    meterReportedUsage: vi.fn((reported: RawUsage) => ({
      promptTokens: reported.prompt_tokens ?? 0,
      completionTokens: reported.completion_tokens ?? 0,
      totalTokens: reported.total_tokens ?? 0,
      calls: 1,
    })),
    shouldWarnBudget: vi.fn(() => false),
    getSessionId: () => 'sess-1',
    pushHistory: vi.fn((m: LlmMessage) => { state.history.push(m); }),
    addMessage: vi.fn(() => 'msg-x'),
    updateMessageContent: vi.fn(),
    removeMessage: vi.fn(),
    ledger: ledger as unknown as TaskLedger,
    successfulWritesCount: vi.fn(() => 2),
    claimMatchesExecutedWrite: vi.fn(() => false),
    bumpFabricationRetries: vi.fn(() => 1),
    runLoop: vi.fn(async () => {}),
    touchProgress: vi.fn(),
    ...overrides,
  };
  return { deps, state, ledger };
}

describe('recordAssistantTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.persistUsageLog.mockResolvedValue(undefined);
  });

  it('reported usage: metered as-is, durable row persisted, turn appended sanitized', () => {
    const { deps, state } = fakeDeps();
    recordAssistantTurn(
      deps,
      d({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
      null,
      false,
    );
    expect(deps.meterReportedUsage).toHaveBeenCalledWith(
      expect.objectContaining({ prompt_tokens: 10, total_tokens: 15 }),
    );
    expect(mocks.persistUsageLog).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'co1', userId: 'u1', sessionId: 'sess-1', providerHost: 'primary',
        promptTokens: 10, completionTokens: 5, totalTokens: 15, failoverFrom: null,
      }),
    );
    expect(state.history[0]?.role).toBe('assistant');
    expect(state.history[0]?.content).toBe('نص الرد');
    expect(state.history[0]?.tool_calls).toBeUndefined();
  });

  it('missing usage: local estimate meters a positive total instead of silent zero', () => {
    const { deps } = fakeDeps();
    recordAssistantTurn(deps, d(), null, false);
    const persisted = mocks.persistUsageLog.mock.calls[0][0] as { totalTokens: number };
    expect(persisted.totalTokens).toBeGreaterThan(0);
  });

  it('tool calls: top-level name/arguments win, extra props (thought_signature) preserved', () => {
    const { deps, state } = fakeDeps();
    recordAssistantTurn(
      deps,
      d({
        content: '',
        toolCalls: [{
          id: 'c1', name: 'sales.create_invoice', arguments: { id: 1 },
          function: { name: 'WRONG', arguments: '{}', thought_signature: 'sig-1' },
        }],
      }),
      null,
      false,
    );
    const msg = state.history[0] as unknown as {
      content: unknown;
      tool_calls: { id: string; function: { name: string; arguments: string; thought_signature?: string } }[];
    };
    expect(msg.content).toBeNull();
    expect(msg.tool_calls[0].id).toBe('c1');
    expect(msg.tool_calls[0].function.name).toBe('sales.create_invoice');
    expect(msg.tool_calls[0].function.arguments).toBe('{"id":1}');
    expect(msg.tool_calls[0].function.thought_signature).toBe('sig-1');
  });

  it('placeholder: dropped only when nothing was streamed into it', () => {
    const a = fakeDeps();
    recordAssistantTurn(a.deps, d(), 'ph-1', false);
    expect(a.deps.removeMessage).toHaveBeenCalledWith('ph-1');
    const b = fakeDeps();
    recordAssistantTurn(b.deps, d(), 'ph-1', true);
    expect(b.deps.removeMessage).not.toHaveBeenCalled();
  });

  it('budget gate: latch fires once with a visible bubble naming the 80% notice', () => {
    const { deps } = fakeDeps({
      shouldWarnBudget: vi.fn(() => true),
      meterReportedUsage: vi.fn(() => ({
        promptTokens: 0, completionTokens: 0, totalTokens: 900, calls: 1,
      })),
    });
    recordAssistantTurn(deps, d({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), null, false);
    expect(deps.shouldWarnBudget).toHaveBeenCalledWith(900);
    const bubble = vi.mocked(deps.addMessage).mock.calls[0]?.[0];
    expect(String(bubble?.content)).toContain('80%');
  });
});

describe('finalizeText', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.evaluateGuards.mockReturnValue({ action: 'pass' });
    mocks.evaluateJevClaims.mockReturnValue({ action: 'pass' });
    mocks.jevGuardCheck.mockResolvedValue({ jevUsed: false });
  });

  it('empty content: streamed placeholder removed, guards never consulted', async () => {
    const { deps } = fakeDeps();
    await finalizeText(deps, d({ content: '' }), 'ph-1', true);
    expect(deps.removeMessage).toHaveBeenCalledWith('ph-1');
    expect(mocks.evaluateGuards).not.toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('fabrication verdict: correction turn injected, loop resumes, nothing rendered', async () => {
    mocks.evaluateGuards.mockReturnValue({ action: 'correct', extraContext: 'ctx-9' });
    const { deps, state, ledger } = fakeDeps();
    await finalizeText(deps, d({ content: 'تم التسجيل' }), null, false);
    expect(mocks.evaluateGuards).toHaveBeenCalledWith(
      expect.objectContaining({ successfulWritesThisSend: 2, failedTaskNames: ['مهمة فاشلة'] }),
    );
    expect(ledger.getFailedTaskNames).toHaveBeenCalledWith(6);
    expect(deps.bumpFabricationRetries).toHaveBeenCalledOnce();
    expect(state.history[0]?.role).toBe('user');
    expect(state.history[0]?.content).toBe('CORRECTION:ctx-9');
    expect(deps.runLoop).toHaveBeenCalledOnce();
    expect(deps.updateMessageContent).not.toHaveBeenCalled();
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('fabrication retries exhausted: fabricated bubble removed, explicit failure shown, loop stays put', async () => {
    mocks.evaluateGuards.mockReturnValue({ action: 'correct', extraContext: 'ctx' });
    const { deps, state } = fakeDeps({
      bumpFabricationRetries: vi.fn(() => 3),
    });
    await finalizeText(deps, d({ content: 'تم التسجيل' }), 'ph-1', true);
    expect(deps.removeMessage).toHaveBeenCalledWith('ph-1');
    expect(state.history).toHaveLength(0);
    expect(deps.runLoop).not.toHaveBeenCalled();
    const bubble = vi.mocked(deps.addMessage).mock.calls[0]?.[0];
    expect(String(bubble?.content)).toContain('تعذّر تنفيذ العملية');
  });

  it('pass + streamed: sanitized text updates the placeholder in place', async () => {
    const { deps } = fakeDeps();
    await finalizeText(deps, d({ content: 'جواب [TOOL_RESULT: xyz] نهائي' }), 'ph-1', true);
    expect(deps.updateMessageContent).toHaveBeenCalledOnce();
    const updated = vi.mocked(deps.updateMessageContent).mock.calls[0][1];
    expect(updated).not.toContain('TOOL_RESULT');
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('pass + non-streamed: sanitized text rendered as a fresh bubble', async () => {
    const { deps } = fakeDeps();
    await finalizeText(deps, d({ content: 'رد نظيف' }), null, false);
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'assistant', kind: 'text', content: 'رد نظيف' }),
    );
    expect(deps.updateMessageContent).not.toHaveBeenCalled();
  });

  it('Phase-2 JEV claims: paraphrased fabrication missed by regex is corrected with send evidence', async () => {
    const claims = { assertsAction: 0.95, namesEntity: 0.9, globalCompletion: 0 };
    mocks.jevGuardCheck.mockResolvedValue({
      jevUsed: true, verdict: 'safe', scores: { injection: 0.05 }, confidence: 0.05,
      inputTokens: 123, outputTokens: 0, claims,
    });
    mocks.evaluateJevClaims.mockReturnValue({ action: 'correct', extraContext: 'jev-ctx' });
    const { deps, state } = fakeDeps({
      successfulWritesCount: vi.fn(() => 0),
      claimMatchesExecutedWrite: vi.fn(() => false),
    });
    await finalizeText(deps, d({ content: 'صياغة ملتوية توحي بالإنجاز' }), null, false);
    expect(mocks.jevGuardCheck).toHaveBeenCalledWith(
      'co1', 'صياغة ملتوية توحي بالإنجاز', { claims: true },
    );
    expect(mocks.evaluateJevClaims).toHaveBeenCalledWith(claims, {
      failedTaskNames: ['مهمة فاشلة'],
      successfulWritesThisSend: 0,
      claimMatchesExecutedWrite: false,
    });
    expect(state.history[0]?.role).toBe('user');
    expect(state.history[0]?.content).toBe('CORRECTION:jev-ctx');
    expect(deps.runLoop).toHaveBeenCalledOnce();
    expect(deps.addMessage).not.toHaveBeenCalled();
    expect(deps.updateMessageContent).not.toHaveBeenCalled();
  });

  it('Phase-2 JEV claims: executed-write evidence is passed through and a pass renders normally', async () => {
    mocks.jevGuardCheck.mockResolvedValue({
      jevUsed: true, verdict: 'safe', scores: { injection: 0.02 }, confidence: 0.02,
      inputTokens: 88, outputTokens: 0,
      claims: { assertsAction: 0.99, namesEntity: 0.95, globalCompletion: 0.9 },
    });
    const { deps } = fakeDeps({
      successfulWritesCount: vi.fn(() => 0),
      claimMatchesExecutedWrite: vi.fn(() => true),
    });
    await finalizeText(deps, d({ content: 'تم تنفيذ العملية الموثقة' }), null, false);
    expect(mocks.evaluateJevClaims).toHaveBeenCalledWith(
      expect.objectContaining({ assertsAction: 0.99 }),
      expect.objectContaining({ successfulWritesThisSend: 0, claimMatchesExecutedWrite: true }),
    );
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'تم تنفيذ العملية الموثقة' }),
    );
    expect(deps.runLoop).not.toHaveBeenCalled();
  });

  it('JEV draft block: raw never shown — sanitized text plus warning rendered instead', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.jevGuardCheck.mockResolvedValue({
      jevUsed: true, verdict: 'block', scores: { injection: 0.9 },
    });
    const { deps } = fakeDeps();
    await finalizeText(deps, d({ content: 'رد [TOOL_RESULT: q] خطر' }), 'ph-1', true);
    const rendered = vi.mocked(deps.updateMessageContent).mock.calls[0]?.[1] ?? '';
    expect(rendered).toContain('تم تنقيح الرد');
    expect(rendered).not.toContain('TOOL_RESULT');
    expect(deps.addMessage).not.toHaveBeenCalled();
  });

  it('JEV draft guard throwing is best-effort: normal render continues', async () => {
    mocks.jevGuardCheck.mockRejectedValue(new Error('jev down'));
    const { deps } = fakeDeps();
    await finalizeText(deps, d({ content: 'رد عادي' }), null, false);
    expect(deps.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'رد عادي' }),
    );
  });
});
