import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  startStream: vi.fn(),
  executeToolCall: vi.fn(),
  resolveTool: vi.fn(),
  ensureToolsRegistered: vi.fn(),
  checkJevPostingTool: vi.fn(),
}));

vi.mock('../api', () => ({
  aiApi: { complete: mocks.complete, startStream: mocks.startStream },
}));

vi.mock('../tools/registry', () => ({
  getVisibleTools: vi.fn(() => []),
  toLlmTools: vi.fn(() => []),
}));
vi.mock('../tools/index', () => ({
  ensureToolsRegistered: mocks.ensureToolsRegistered,
}));

vi.mock('../entityResolver', () => ({
  resolveEntitiesInText: vi.fn(async (_text: string) => ({ all: [], highConfidence: [], corrections: [], text: _text })),
  // Unified path (Phase 1+2): send() now resolves via entityService, which
  // reads searchEntities + needsEntityResolution from this module.
  searchEntities: vi.fn(async () => []),
  needsEntityResolution: vi.fn(() => false),
}));

vi.mock('./toolExecutor', () => ({
  executeToolCall: mocks.executeToolCall,
  resolveTool: mocks.resolveTool,
}));

vi.mock('../jev/jevPostingGuard', async () => {
  const actual = await vi.importActual<typeof import('../jev/jevPostingGuard')>('../jev/jevPostingGuard');
  return { ...actual, checkJevPostingTool: mocks.checkJevPostingTool };
});

vi.mock('./batchRunner', () => ({
  runBatch: vi.fn(async () => null),
  batchProgressLine: vi.fn(() => 'أُنجز 0 — فشل 0 — تُخطّي 0 — متبقٍ 0 (من 0)'),
  extractResultRef: vi.fn(() => null),
}));

// fetchLiveContext reads invoice flags via the shared tax helper — keep it
// off the real database in unit tests.
vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({
  // The adapter module also exports isElectronPg (transport selection).
  // These tests drive the adapter fallback, so it answers false.
  isElectronPg: vi.fn(() => false),
    query: vi.fn(async () => ({ success: true, rows: [] })),
  })),
  isElectronPg: vi.fn(() => false),
}));

import { getChatEngine } from './chatEngine';
import { stripUntrustedFences } from './llmParts';
import { getDbAdapter } from '@/core/database/adapters';
import { useAiStore } from '../store';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import type { ToolDefinition } from '../types';
import type { User } from '@/modules/auth/types';
import { attachmentBlobStats, clearAttachmentBlobs, putAttachmentBlob } from '../attachments/attachmentBlobs';

const user: User = {
  id: '00000000-0000-0000-0000-000000000002',
  username: 'admin',
  email: 'admin@example.com',
  role: 'super_admin',
  isActive: true,
};

function tool(dangerLevel: 'read' | 'write'): ToolDefinition {
  return {
    name: dangerLevel === 'read' ? 'test.read' : 'test.write',
    labelAr: dangerLevel === 'read' ? 'قراءة اختبارية' : 'كتابة اختبارية',
    descriptionAr: 'أداة اختبار',
    permission: 'core.view',
    dangerLevel,
    parameters: { type: 'object', properties: {} },
    summarizeArgs: () => 'ملخص العملية',
    execute: async () => ({}),
  };
}

function postingTool(): ToolDefinition {
  return {
    ...tool('write'),
    name: 'sales.post_invoice',
    permission: 'sales.post',
    descriptionAr: 'ترحيل فاتورة مبيعات',
  };
}

describe('ChatEngine', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.checkJevPostingTool.mockResolvedValue({
      applicable: false,
      result: {
        verdict: 'allow',
        riskScore: 0,
        periodClosedProb: 0,
        vatOkProb: 1,
        confidence: 0,
        reason: 'JEV غير متاح',
        jevUsed: false,
        latencyMs: 0,
      },
    });
    useAuthStore.getState().logout();
    useAuthStore.getState().login(user);
    useAppStore.setState({
      activeCompany: {
        id: '00000000-0000-0000-0000-000000000001',
        name: 'شركة الاختبار',
        currency: 'YER',
      },
    });
    getChatEngine().reset();
    clearAttachmentBlobs();
  });

  it('sends user text and stores the final assistant response', async () => {
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: { content: 'إجمالي المبيعات 1000 ر.ي', toolCalls: [], finishReason: 'stop', usage: null },
    });

    await getChatEngine().send('ما إجمالي المبيعات؟');

    expect(mocks.ensureToolsRegistered).toHaveBeenCalledOnce();
    expect(mocks.complete).toHaveBeenCalledOnce();
    const payload = mocks.complete.mock.calls[0][0];
    expect(payload.companyId).toBe('00000000-0000-0000-0000-000000000001');
    expect(payload.messages[0].role).toBe('system');
    expect(payload.messages[1]).toEqual({
      role: 'user',
      content: expect.stringContaining('ما إجمالي المبيعات؟'),
    });
    expect(String(payload.messages[1].content)).toContain('<system_context>');
    expect(useAiStore.getState().messages).toEqual([
      expect.objectContaining({ role: 'user', kind: 'text', content: 'ما إجمالي المبيعات؟' }),
      expect.objectContaining({ role: 'assistant', kind: 'text', content: 'إجمالي المبيعات 1000 ر.ي' }),
    ]);
    expect(useAiStore.getState().isProcessing).toBe(false);
  });

  it('does NOT duplicate a streamed final text answer (placeholder is the bubble)', async () => {
    // NOTE: the streamed text must NOT be claim-shaped ('تم إنشاء المورد…'
    // would now — correctly — trip the anti-fabrication guard since zero
    // tools executed). This test pins placeholder dedup, not the guard.
    mocks.startStream.mockReturnValueOnce((async function* () {
      yield { type: 'content', content: 'تم استلام طلبك، كيف أساعدك؟' };
    })());

    await getChatEngine().send('اضف مورد باسم الشجاع للتجارة');

    expect(mocks.startStream).toHaveBeenCalledOnce();
    expect(mocks.complete).not.toHaveBeenCalled();
    const assistantTexts = useAiStore.getState().messages.filter(
      (m) => m.role === 'assistant' && m.kind === 'text'
    );
    expect(assistantTexts).toHaveLength(1);
    expect(assistantTexts[0].content).toBe('تم استلام طلبك، كيف أساعدك؟');
    expect(useAiStore.getState().isProcessing).toBe(false);
  });

  it('executes read tools immediately then continues to a final answer', async () => {
    mocks.resolveTool.mockReturnValue(tool('read'));
    mocks.executeToolCall.mockResolvedValueOnce({ ok: true, result: { total: 1250 } });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'read-1', name: 'test.read', arguments: { month: 7 } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'الإجمالي 1250 ر.ي', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('احسب الإجمالي');

    expect(mocks.executeToolCall).toHaveBeenCalledWith(
      'test.read',
      { month: 7 },
      expect.objectContaining({
        companyId: '00000000-0000-0000-0000-000000000001',
        userId: user.id,
      })
    );
    expect(mocks.complete).toHaveBeenCalledTimes(2);
    const messages = useAiStore.getState().messages;
    expect(messages[1].toolCall).toEqual(expect.objectContaining({ status: 'success', dangerLevel: 'read' }));
    expect(messages[2].content).toBe('الإجمالي 1250 ر.ي');
  });

  it('pauses a write tool for confirmation and resumes after approval', async () => {
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.executeToolCall.mockResolvedValueOnce({ ok: true, result: { id: 'invoice-1' } });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'write-1', name: 'test.write', arguments: { amount: 500 } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'تم إنشاء المستند', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('أنشئ مستنداً');

    let messages = useAiStore.getState().messages;
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    expect(messages[1].toolCall).toEqual(expect.objectContaining({
      callId: 'write-1',
      status: 'pending-confirmation',
      argsSummary: 'ملخص العملية',
    }));


    await getChatEngine().resolveConfirmation('write-1', true);

    messages = useAiStore.getState().messages;
    expect(mocks.executeToolCall).toHaveBeenCalledOnce();
    expect(messages[1].toolCall?.status).toBe('success');
    expect(messages[2].content).toBe('تم إنشاء المستند');
  });

  it('does not create an approvable card when JEV blocks a posting tool', async () => {
    const posting = postingTool();
    mocks.resolveTool.mockReturnValue(posting);
    mocks.checkJevPostingTool.mockResolvedValueOnce({
      applicable: true,
      result: {
        verdict: 'block',
        riskScore: 3,
        periodClosedProb: 0.95,
        vatOkProb: 1,
        confidence: 0.95,
        reason: 'الفترة مقفلة',
        jevUsed: true,
        latencyMs: 1,
      },
    });
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: '',
        toolCalls: [{ id: 'jev-block-1', name: posting.name, arguments: { invoiceId: 'inv-1' } }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });

    await getChatEngine().send('رحّل الفاتورة');

    const card = useAiStore.getState().messages.find((m) => m.toolCall?.callId === 'jev-block-1')?.toolCall;
    expect(card?.status).toBe('error');
    expect(card?.resultSummary).toContain('JEV');
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
  });

  it('rechecks JEV at approval and refuses a block that arrived after the card', async () => {
    const posting = postingTool();
    mocks.resolveTool.mockReturnValue(posting);
    mocks.checkJevPostingTool
      .mockResolvedValueOnce({
        applicable: true,
        result: {
          verdict: 'allow',
          riskScore: 0,
          periodClosedProb: 0,
          vatOkProb: 1,
          confidence: 0.8,
          reason: 'سليم',
          jevUsed: true,
          latencyMs: 1,
        },
      })
      .mockResolvedValueOnce({
        applicable: true,
        result: {
          verdict: 'block',
          riskScore: 3,
          periodClosedProb: 0.95,
          vatOkProb: 1,
          confidence: 0.95,
          reason: 'الفترة مقفلة',
          jevUsed: true,
          latencyMs: 1,
        },
      });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'jev-approval-1', name: posting.name, arguments: { invoiceId: 'inv-1' } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'لم يتم التنفيذ', toolCalls: [], finishReason: 'stop', usage: null },
      });

    const engine = getChatEngine();
    await engine.send('رحّل الفاتورة');
    await engine.resolveConfirmation('jev-approval-1', true);

    const card = useAiStore.getState().messages.find((m) => m.toolCall?.callId === 'jev-approval-1')?.toolCall;
    expect(card?.status).toBe('error');
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
  });

  it('P0-2: blocks a new send while a confirmation card is pending (no wire corruption)', async () => {
    // A new user turn after a dangling assistant(tool_calls) broke the wire
    // protocol permanently (provider 400s until reset) or made the model
    // re-issue the same write. send() must refuse loudly instead.
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: '',
        toolCalls: [{ id: 'write-2', name: 'test.write', arguments: { amount: 700 } }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });

    await getChatEngine().send('أنشئ مستنداً');
    const completeCallsBefore = mocks.complete.mock.calls.length;

    await getChatEngine().send('رسالة جديدة قبل التأكيد');
    // No new LLM call was made…
    expect(mocks.complete.mock.calls.length).toBe(completeCallsBefore);
    // …and the user was told why, honestly.
    const last = useAiStore.getState().messages.at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.kind).toBe('error');
    expect(String(last?.content)).toMatch(/تأكيد|بطاق/);

    // Resolving the card still works afterwards.
    mocks.executeToolCall.mockResolvedValueOnce({ ok: true, result: { id: 'x' } });
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: { content: 'تم', toolCalls: [], finishReason: 'stop', usage: null },
    });
    await getChatEngine().resolveConfirmation('write-2', true);
    expect(mocks.executeToolCall).toHaveBeenCalledOnce();
  });

  it('P0-2: inserts the tool result right after its partner assistant(tool_calls)', async () => {    // Tail-appending produced "[assistant(tc)] → user → [tool]" wires that
    // providers reject forever. The result must sit at partner index + 1.
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.executeToolCall.mockResolvedValueOnce({ ok: true, result: { id: 'x' } });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'write-3', name: 'test.write', arguments: {} }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'تم', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('أنشئ');
    await getChatEngine().resolveConfirmation('write-3', true);

    const history = (getChatEngine() as unknown as { history: Array<{ role: string; tool_calls?: Array<{ id?: string }>; tool_call_id?: string }> }).history;
    const partnerIdx = history.findIndex(
      (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc?.id === 'write-3'),
    );
    expect(partnerIdx).toBeGreaterThanOrEqual(0);
    const next = history[partnerIdx + 1];
    expect(next?.role).toBe('tool');
    expect(next?.tool_call_id).toBe('write-3');
  });

  it('pins batchId and starts the worker when an approved write returns startBatchRun', async () => {
    // Regression for the invisible-batch bug: the approval card computed
    // argsSummary but never rendered it, and nothing proved that approving a
    // batch actually launches the worker. This locks the whole chain.
    const { runBatch } = await import('./batchRunner');
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.executeToolCall.mockResolvedValueOnce({
      ok: true,
      result: { batchId: 'b1', total: 3, startBatchRun: 'b1' },
    });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'batch-1', name: 'ai.enqueue_batch', arguments: { items: [] } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'تم', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('سجّل 3 فواتير');
    await getChatEngine().resolveConfirmation('batch-1', true);

    expect(runBatch).toHaveBeenCalledOnce();
    expect(vi.mocked(runBatch).mock.calls[0].slice(0, 3)).toEqual([
      '00000000-0000-0000-0000-000000000001',
      user.id,
      'b1',
    ]);
    const messages = useAiStore.getState().messages;
    const card = messages.find((m) => m.toolCall?.callId === 'batch-1');
    expect(card?.toolCall?.batchId).toBe('b1');
  });

  it('leaves no empty bubble when a streamed reply carries only tool calls', async () => {
    // Regression (2026-09-08 session): two empty assistant text bubbles
    // lingered after batch cards — the streaming placeholder was only
    // removed on the text path, never on the tool-calls path.
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.startStream.mockReturnValueOnce((async function* () {
      // content chunks absent — tool call deltas only
      yield { type: 'tool_call_delta', toolCall: { index: 0, id: 'w-9', function: { name: 'test.write', arguments: '{}' } } };
      yield { type: 'finish', finishReason: 'tool_calls' };
    })());
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: { content: 'تم', toolCalls: [], finishReason: 'stop', usage: null },
    });

    await getChatEngine().send('نفذ');
    await getChatEngine().resolveConfirmation('w-9', false);

    const empties = useAiStore.getState().messages.filter(
      (m) => m.role === 'assistant' && m.kind === 'text' && !m.content,
    );
    expect(empties).toEqual([]);
  });

  it('records a rejected write call without executing it', async () => {
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'write-2', name: 'test.write', arguments: {} }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'تم إلغاء العملية', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('نفذ عملية');
    await getChatEngine().resolveConfirmation('write-2', false);

    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    const messages = useAiStore.getState().messages;
    expect(messages[1].toolCall?.status).toBe('rejected');
    expect(messages[2].content).toBe('تم إلغاء العملية');
  });

  it('refuses a singleton write identical to a session-executed one (no duplicate documents)', async () => {
    // Live 2026-10-02: a failed batch's items were re-issued one by one,
    // minting PINV-0004 as a duplicate of PINV-0001 while the batch still
    // said "failed". An identical singleton must be refused, not carded.
    mocks.resolveTool.mockReturnValue(tool('write'));
    const args = { a: 1 };
    mocks.complete.mockResolvedValue({
      success: true,
      data: { content: '', toolCalls: [], finishReason: 'stop', usage: null },
    });
    mocks.executeToolCall.mockResolvedValue({ ok: true, result: { id: 'x1' } });

    // First issuance → approved → executed → key registered.
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: '',
        toolCalls: [{ id: 'dup-1', name: 'test.write', arguments: args }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });
    await getChatEngine().send('نفذ');
    await getChatEngine().resolveConfirmation('dup-1', true);
    expect(mocks.executeToolCall).toHaveBeenCalledTimes(1);

    // Identical re-issuance → honest refusal, no card, no execution.
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: '',
        toolCalls: [{ id: 'dup-2', name: 'test.write', arguments: args }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });
    await getChatEngine().send('نفذ مجددا');
    expect(mocks.executeToolCall).toHaveBeenCalledTimes(1);
    const messages = useAiStore.getState().messages;
    expect(messages.some((m) => m.toolCall?.callId === 'dup-2')).toBe(false);
    expect(messages.some((m) => typeof m.content === 'string' && m.content.includes('نُفذت هذه العملية فعلاً'))).toBe(true);
  });

  it('stops re-issuing confirmation cards after the SAME write call fails twice (identical-retry guard)', async () => {
    // Regression: a model stuck in approve→fail→retry-verbatim loop spawned
    // confirmation cards forever. The guard caps identical retries at 2 —
    // the 3rd identical call gets an honest error message, no more cards.
    mocks.resolveTool.mockReturnValue(tool('write'));
    // 1st issuance → confirmation → execution FAILS
    // 2nd issuance → confirmation → execution FAILS again
    // 3rd issuance → NO CARD, honest stop
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'retry-1', name: 'test.write', arguments: { employeeId: 'e1' } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'retry-2', name: 'test.write', arguments: { employeeId: 'e1' } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'retry-3', name: 'test.write', arguments: { employeeId: 'e1' } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      });
    mocks.executeToolCall
      .mockResolvedValueOnce({ ok: false, error: 'invalid input syntax for type timestamp: "08:00"' })
      .mockResolvedValueOnce({ ok: false, error: 'invalid input syntax for type timestamp: "08:00"' });

    const engine = getChatEngine();

    // Round 1: card issued, user approves, execution fails
    await engine.send('سجّل الحضور');
    let messages = useAiStore.getState().messages;
    expect(messages[1].toolCall?.status).toBe('pending-confirmation');
    await engine.resolveConfirmation('retry-1', true);

    // Round 2: model retries verbatim → card again, user approves, fails again
    messages = useAiStore.getState().messages;
    const secondCard = messages.find((m) => m.toolCall?.callId === 'retry-2');
    expect(secondCard?.toolCall?.status).toBe('pending-confirmation');
    await engine.resolveConfirmation('retry-2', true);
    expect(mocks.executeToolCall).toHaveBeenCalledTimes(2);

    // Round 3: model retries verbatim AGAIN → NO confirmation card, honest error + stop
    messages = useAiStore.getState().messages;
    const thirdCard = messages.find((m) => m.toolCall?.callId === 'retry-3');
    expect(thirdCard).toBeUndefined();
    const stopMsg = messages.find((m) => m.kind === 'error' && m.content.includes('توقف تلقائي'));
    expect(stopMsg).toBeDefined();
    expect(stopMsg?.content).toContain('test.write');
    // The doomed call was NEVER executed a 3rd time
    expect(mocks.executeToolCall).toHaveBeenCalledTimes(2);
  });

  it('allows retrying a write after arguments CHANGE (guard keys on the exact args)', async () => {
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'fix-1', name: 'test.write', arguments: { amount: -5 } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'fix-2', name: 'test.write', arguments: { amount: 10 } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'تم التنفيذ بالمعطيات المصححة', toolCalls: [], finishReason: 'stop', usage: null },
      });
    mocks.executeToolCall
      .mockResolvedValueOnce({ ok: false, error: 'المبلغ يجب أن يكون موجباً' })
      .mockResolvedValueOnce({ ok: true, result: { id: 'doc-9' } });

    const engine = getChatEngine();
    await engine.send('أنشئ العملية');
    await engine.resolveConfirmation('fix-1', true);

    // Different args → NEW confirmation card (not blocked by the guard)
    const messages = useAiStore.getState().messages;
    const secondCard = messages.find((m) => m.toolCall?.callId === 'fix-2');
    expect(secondCard?.toolCall?.status).toBe('pending-confirmation');
    await engine.resolveConfirmation('fix-2', true);
    expect(mocks.executeToolCall).toHaveBeenCalledTimes(2);
  });

  it('treats UNKNOWN tool names as write (fail-closed) — confirmation card, never silent execution', async () => {
    // Regression: `tool?.dangerLevel === 'write' ? write : read` sent any
    // unregistered name (model hallucination, e.g. "sales.craete_invoice")
    // straight to the read path where it executed without user approval.
    mocks.resolveTool.mockReturnValue(undefined);
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: '',
        toolCalls: [{ id: 'unknown-1', name: 'sales.craete_invoice', arguments: { amount: 1 } }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });

    await getChatEngine().send('سجل فاتورة');

    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    const messages = useAiStore.getState().messages;
    expect(messages[1].toolCall).toEqual(expect.objectContaining({
      callId: 'unknown-1',
      status: 'pending-confirmation',
      dangerLevel: 'write',
    }));
  });

  describe('anti-fabrication guard', () => {
    beforeEach(() => {
      // Empty stream → runLoop falls back to the mocked complete() calls
      mocks.startStream.mockReturnValue((async function* () {
        // yields nothing
      })());
    });

    it('removes a fabricated success reply and forces a real tool call on retry', async () => {
      // Real session failure: model answered with an invented invoice number
      // WITHOUT calling any create tool — nothing reached the DB.
      vi.mocked(mocks.resolveTool).mockReturnValue(undefined);
      mocks.complete
        .mockResolvedValueOnce({
          success: true,
          data: {
            content: 'تم إنشاء وترحيل فاتورة المبيعات للعميل:\n• رقم الفاتورة: INV-0001\n• الحالة: مرحّل (Posted)\n• الإجمالي: 274,850 ر.ي',
            toolCalls: [],
            finishReason: 'stop',
            usage: null,
          },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'لم تُنفَّذ أي عملية بعد — سأستدعي أداة الإنشاء الآن.', toolCalls: [], finishReason: 'stop', usage: null },
        });

      await getChatEngine().send('سجل فاتورة مبيعات لغدرة');

      const messages = useAiStore.getState().messages;
      // The fabricated reply must NOT be displayed
      expect(messages.some((m) => m.kind === 'text' && m.content.includes('INV-0001'))).toBe(false);
      // The retry answer IS displayed
      expect(messages[messages.length - 1].content).toContain('لم تُنفَّذ أي عملية');
      // The correction nudge was injected into the LLM history
      const secondCall = mocks.complete.mock.calls[1][0];
      const last = secondCall.messages[secondCall.messages.length - 1];
      expect(last.role).toBe('user');
      expect(String(last.content)).toContain('[System guard');
    });

    it('corrects replies that only IMITATE tool-call blocks textually', async () => {
      vi.mocked(mocks.resolveTool).mockReturnValue(undefined);
      mocks.complete
        .mockResolvedValueOnce({
          success: true,
          data: {
            content: '[تم تنفيذ: accounting.create_payment_voucher] {"voucherNumber":"PV-000002"}\nتم صرف المبلغ بنجاح.',
            toolCalls: [],
            finishReason: 'stop',
            usage: null,
          },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'أعتذر — لم يُنفَّذ شيء، سأستخدم الأداة الفعلية.', toolCalls: [], finishReason: 'stop', usage: null },
        });

      await getChatEngine().send('سجل سند صرف');

      const messages = useAiStore.getState().messages;
      expect(messages.some((m) => m.kind === 'text' && m.content.includes('PV-000002'))).toBe(false);
      expect(messages[messages.length - 1].content).toContain('لم يُنفَّذ شيء');
    });

    it('passes through honest answers that merely REPORT existing documents (no claim verbs)', async () => {
      vi.mocked(mocks.resolveTool).mockReturnValue(undefined);
      mocks.complete.mockResolvedValueOnce({
        success: true,
        data: {
          content: 'نعم، فاتورة غدرة مسجّلة برقم INV-0001 وحالتها مرحّلة بحسب السجلات.',
          toolCalls: [],
          finishReason: 'stop',
          usage: null,
        },
      });

      await getChatEngine().send('هل سُجلت فاتورة غدرة؟');

      const messages = useAiStore.getState().messages;
      expect(messages[messages.length - 1].content).toContain('INV-0001');
      expect(mocks.complete).toHaveBeenCalledTimes(1);
    });

    it('P1: an honest follow-up summary of an EARLIER real write passes the guard', async () => {
      // Turn 1 executes a real write whose result contains PV-000123.
      // Turn 2 (fresh send, empty successfulWrites) honestly summarizes it.
      // The old per-send guard deleted the true summary as "fabrication" and
      // pressured the model to re-execute → duplicate document. The history
      // cross-check must let evidence-backed claims through.
      mocks.resolveTool.mockReturnValue(tool('write'));
      mocks.executeToolCall.mockResolvedValueOnce({
        ok: true,
        result: { voucherId: 'v-9', voucherNumber: 'PV-000123', posted: true },
      });
      mocks.complete
        .mockResolvedValueOnce({
          success: true,
          data: {
            content: '',
            toolCalls: [{ id: 'w-ev', name: 'test.write', arguments: { amount: 50 } }],
            finishReason: 'tool_calls',
            usage: null,
          },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'تم إنشاء السند PV-000123', toolCalls: [], finishReason: 'stop', usage: null },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'نعم — قمت بإنشاء سند الصرف PV-000123 وهو مرحّل.', toolCalls: [], finishReason: 'stop', usage: null },
        });

      const engine = getChatEngine();
      await engine.send('أنشئ سند صرف');
      await engine.resolveConfirmation('w-ev', true);
      await engine.send('شو صار بالسند؟');

      const messages = useAiStore.getState().messages;
      const last = messages[messages.length - 1];
      expect(last.content).toContain('PV-000123');
      // …and it was NOT replaced by a fabrication correction
      expect(String(last.content)).not.toContain('[System guard');
      expect(mocks.executeToolCall).toHaveBeenCalledTimes(1);
    });

    it('P1-3: an honest NUMBERLESS follow-up summary after a real write passes', async () => {
      // "قمت بإنشاء العميل بنجاح" (no document number) after a real
      // customer write whose JSON result carries English keys — the AR↔EN
      // evidence bridge must let it through, or the model re-executes and
      // mints a duplicate customer.
      mocks.resolveTool.mockReturnValue(tool('write'));
      mocks.executeToolCall.mockResolvedValueOnce({
        ok: true,
        result: { customerId: 'c-1', customerName: 'شركة الأمل', code: 'CUST-0042' },
      });
      mocks.complete
        .mockResolvedValueOnce({
          success: true,
          data: {
            content: '',
            toolCalls: [{ id: 'w-cust', name: 'test.write', arguments: { name: 'شركة الأمل' } }],
            finishReason: 'tool_calls',
            usage: null,
          },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'تم إنشاء العميل CUST-0042', toolCalls: [], finishReason: 'stop', usage: null },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'نعم — قمت بإنشاء العميل شركة الأمل بنجاح.', toolCalls: [], finishReason: 'stop', usage: null },
        });

      const engine = getChatEngine();
      await engine.send('أنشئ عميل شركة الأمل');
      await engine.resolveConfirmation('w-cust', true);
      await engine.send('شو صار بالعميل؟');

      const messages = useAiStore.getState().messages;
      const last = messages[messages.length - 1];
      expect(last.content).toContain('شركة الأمل');
      expect(String(last.content)).not.toContain('[System guard');
      expect(mocks.executeToolCall).toHaveBeenCalledTimes(1);
    });

    it('P1-3: a numberless claim with NO supporting write is still corrected', async () => {
      // Same words, zero executions anywhere — fabrication must be caught.
      vi.mocked(mocks.resolveTool).mockReturnValue(undefined);
      mocks.complete
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'قمت بإنشاء العميل شركة الأمل بنجاح.', toolCalls: [], finishReason: 'stop', usage: null },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { content: 'لم يُنفَّذ شيء — سأستدعي أداة الإنشاء الآن.', toolCalls: [], finishReason: 'stop', usage: null },
        });

      await getChatEngine().send('أنشئ عميلاً جديداً');

      const messages = useAiStore.getState().messages;
      expect(messages.some((m) => m.kind === 'text' && m.content.includes('شركة الأمل'))).toBe(false);
      expect(messages[messages.length - 1].content).toContain('لم يُنفَّذ شيء');
    });
  });

  describe('session token budget (B2)', () => {
    function mockBudgetedSettings(budget: string) {
      vi.mocked(getDbAdapter).mockResolvedValue({
        query: vi.fn(async (sql: string) => {
          if (typeof sql === 'string' && sql.includes('ai.token_budget_per_session')) {
            return { success: true, rows: [{ key: 'ai.token_budget_per_session', value: budget }] };
          }
          return { success: true, rows: [] };
        }),
      } as unknown as Awaited<ReturnType<typeof getDbAdapter>>);
    }

    it('warns once at 80% but still answers', async () => {
      mockBudgetedSettings('1000');
      mocks.complete.mockResolvedValueOnce({
        success: true,
        data: {
          content: 'تم',
          toolCalls: [],
          finishReason: 'stop',
          usage: { prompt_tokens: 800, completion_tokens: 50, total_tokens: 850 },
        },
      });

      await getChatEngine().send('مرحبا');

      const texts = useAiStore.getState().messages.filter((m) => m.kind === 'text').map((m) => m.content);
      expect(texts.some((c) => String(c).includes('80%'))).toBe(true);
      expect(texts[texts.length - 1]).toBe('تم');
    });

    it('stops honestly at 100% before the next provider call', async () => {
      mockBudgetedSettings('1000');
      mocks.resolveTool.mockReturnValue(tool('read'));
      mocks.executeToolCall.mockResolvedValue({ ok: true, result: { total: 1 } });
      mocks.complete.mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'r-1', name: 'test.read', arguments: {} }],
          finishReason: 'tool_calls',
          usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200 },
        },
      });

      await getChatEngine().send('احسب');

      // The over-budget turn finished (read executed), but NO second
      // provider call was issued — the loop stopped with an honest error.
      expect(mocks.complete).toHaveBeenCalledTimes(1);
      const last = useAiStore.getState().messages[useAiStore.getState().messages.length - 1];
      expect(last.kind).toBe('error');
      expect(String(last.content)).toContain('ميزانية');
    });

    it('unlimited budget (no setting) never warns or stops', async () => {
      mocks.complete.mockResolvedValueOnce({
        success: true,
        data: {
          content: 'تم',
          toolCalls: [],
          finishReason: 'stop',
          usage: { prompt_tokens: 50000, completion_tokens: 50000, total_tokens: 100000 },
        },
      });

      await getChatEngine().send('مرحبا');

      const texts = useAiStore.getState().messages.filter((m) => m.kind === 'text').map((m) => String(m.content));
      expect(texts.some((c) => c.includes('80%'))).toBe(false);
      expect(texts[texts.length - 1]).toBe('تم');
    });
  });

  it('shows provider errors as assistant error messages', async () => {
    mocks.complete.mockResolvedValueOnce({ success: false, error: 'Provider unavailable' });

    await getChatEngine().send('مرحبا');

    expect(useAiStore.getState().messages[1]).toEqual(expect.objectContaining({
      kind: 'error',
      content: 'Provider unavailable',
    }));
  });

  it('reset clears messages and starts a new system history', async () => {
    mocks.complete.mockResolvedValue({
      success: true,
      data: { content: 'رد', toolCalls: [], finishReason: 'stop', usage: null },
    });

    await getChatEngine().send('الأولى');
    getChatEngine().reset();
    await getChatEngine().send('الثانية');

    const secondPayload = mocks.complete.mock.calls[1][0];
    expect(secondPayload.messages).toHaveLength(2);
    expect(secondPayload.messages[1]).toEqual({
      role: 'user',
      content: expect.stringContaining('الثانية'),
    });
    expect(useAiStore.getState().messages).toHaveLength(2);
  });

  it('disposeSession clears renderer transcript and attachment binaries', () => {
    putAttachmentBlob('blob-1', 'data:application/octet-stream;base64,AA==', 12);
    useAiStore.getState().addMessage({ role: 'user', kind: 'text', content: 'بيانات المستخدم السابق' });

    getChatEngine().disposeSession();

    expect(useAiStore.getState().messages).toEqual([]);
    expect(attachmentBlobStats().count).toBe(0);
  });
  it('preserves thought_signature (Gemini extras) on round-trip to LLM history', async () => {
    mocks.resolveTool.mockReturnValue(tool('read'));
    mocks.executeToolCall.mockResolvedValueOnce({ ok: true, result: { total: 99 } });

    // Turn 1: LLM returns a tool_call with thought_signature in the function object
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: '',
        toolCalls: [{
          id: 'read-1',
          name: 'test.read',
          arguments: { x: 1 },
          function: { thought_signature: 'sig-abc-123' },
        }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });
    // Turn 2: final text
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: { content: 'انتهى', toolCalls: [], finishReason: 'stop', usage: null },
    });

    await getChatEngine().send('شغّل الأداة');

    // The 2nd complete call carries the assistant tool_call back to the LLM.
    // The thought_signature must survive the round-trip.
    const secondPayload = mocks.complete.mock.calls[1][0];
    const assistantMsgWithTool = secondPayload.messages.find(
      (m: { role: string; tool_calls?: unknown[] }) =>
        m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
    );
    expect(assistantMsgWithTool).toBeDefined();
    const toolCall = (assistantMsgWithTool as { tool_calls: { function: Record<string, unknown> }[] }).tool_calls[0];
    expect(toolCall.function.thought_signature).toBe('sig-abc-123');
    expect(toolCall.function.name).toBe('test.read');
  });

  it('P1: a failed stream done-result is NOT presented as success (falls back honestly)', async () => {
    // The provider aborted mid-report (90s abort/timeout surface as
    // done={success:false}) AFTER delivering partial chunks. The old code
    // (`for await` discards the done value) presented the truncation as a
    // complete success. Now the engine must route to the non-streaming
    // fallback instead.
    mocks.startStream.mockReturnValueOnce((async function* () {
      yield { type: 'content', content: 'تقرير جزئي…' };
      return { success: false, error: 'provider timeout at 90s' };
    })());
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: { content: 'التقرير الكامل بعد إعادة المحاولة', toolCalls: [], finishReason: 'stop', usage: null },
    });

    await getChatEngine().send('اعرض التقرير');

    expect(mocks.complete).toHaveBeenCalledOnce();
    const texts = useAiStore.getState().messages.filter(
      (m) => m.role === 'assistant' && m.kind === 'text',
    );
    expect(texts).toHaveLength(1);
    expect(texts[0].content).toBe('التقرير الكامل بعد إعادة المحاولة');
  });

  it('does NOT spread name/arguments from tc.function over the top-level values', async () => {
    // Defensive: even if tc.function contains stale name/arguments, we should
    // not allow them to override the authoritative top-level values.
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: {
        content: 'مرحباً',
        toolCalls: [{
          id: 'read-2',
          name: 'correct.name',
          arguments: { foo: 'bar' },
          function: {
            name: 'WRONG.name',
            arguments: '{"stale": true}',
            thought_signature: 'sig-xyz',
          },
        }],
        finishReason: 'tool_calls',
        usage: null,
      },
    });

    await getChatEngine().send('اختبار');

    // The LLM only got one call (final text) — but the round-trip is on the FIRST
    // response. We need to inspect the history directly. Pull via a fresh send.
    // Since this test only ran one send and got a text response with tool_calls,
    // we check the assistant message in messages via a second turn:
    // (P0-2: a new send is blocked while a card is pending — resolve the
    // pending unknown-tool card first so the second turn can proceed.)
    const pendingId = 'read-2';
    await getChatEngine().resolveConfirmation(pendingId, false);
    mocks.complete.mockResolvedValueOnce({
      success: true,
      data: { content: 'النهاية', toolCalls: [], finishReason: 'stop', usage: null },
    });
    await getChatEngine().send('دوّر');

    const secondPayload = mocks.complete.mock.calls[1][0];
    const assistantMsgWithTool = secondPayload.messages.find(
      (m: { role: string; tool_calls?: unknown[] }) =>
        m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
    );
    expect(assistantMsgWithTool).toBeDefined();
    const toolCall = (assistantMsgWithTool as { tool_calls: { function: Record<string, unknown> }[] }).tool_calls[0];
    expect(toolCall.function.name).toBe('correct.name');
    expect(toolCall.function.arguments).toBe('{"foo":"bar"}');
    expect(toolCall.function.thought_signature).toBe('sig-xyz');
    // 25s: resolveConfirmation's resume hits the exhausted stream mock ->
    // fallback fails -> the one legitimate 15s transient retry runs first.
  }, 25000);

  // ── المرحلة 21: العقل التنفيذي المنظم ────────────────────────────────────

  it('feeds the FINAL batch state (named failures + action) to the model after Batch-Await', async () => {
    // الجلسة 2026-09-14: كنافة فشل إنشاؤها والمساعد لم يخبر المستخدم أبداً
    // ولا اقترح إنشاءه — بحث عنه 15 مرة وفشل الـ BOM صامتاً. الآن الدفعة
    // تعمل داخل التأكيد والنتيجة النهائية (بأسماء الفاشل + الإرشاد) تصل
    // النموذج كنتيجة أداة فوراً.
    const { runBatch } = await import('./batchRunner');
    vi.mocked(runBatch).mockResolvedValueOnce({
      id: 'b1',
      kind: 'mixed',
      title: 'إضافة المنتجات',
      status: 'partial',
      totalCount: 15,
      doneCount: 14,
      failedCount: 1,
      skippedCount: 0,
      createdAt: '',
      updatedAt: '',
      items: [
        {
          id: 'i5', seq: 4, toolName: 'inventory.create_product',
          args: { nameAr: 'كنافة' }, afterSeq: null, label: null, ref: null,
          resultData: null, status: 'failed', attempts: 4,
          lastError: 'بيانات غير صالحة', errorCode: 'INVALID', resultRef: null,
        },
      ],
    } as never);
    mocks.resolveTool.mockReturnValue(tool('write'));
    mocks.executeToolCall.mockResolvedValueOnce({
      ok: true,
      result: { batchId: 'b1', total: 15, startBatchRun: 'b1' },
    });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'batch-1', name: 'ai.enqueue_batch', arguments: { items: [] } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'فشل كنافة — أتريد إنشاءه؟', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('أضف 15 منتجاً');
    await getChatEngine().resolveConfirmation('batch-1', true);

    // نتيجة الأداة للنموذج تحمل الحالة النهائية بأسماء الفاشل + الإرشاد.
    // (الحمولة مسيّجة بـ untrusted fence — تُجرَّد قبل التحليل.)
    const history = (getChatEngine() as unknown as { history: Array<{ role: string; tool_call_id?: string; content?: string }> }).history;
    const toolResult = history.find((m) => m.role === 'tool' && m.tool_call_id === 'batch-1');
    expect(toolResult).toBeDefined();
    const parsed = JSON.parse(stripUntrustedFences(String(toolResult!.content)));
    expect(parsed.batchOutcome.status).toBe('partial');
    expect(parsed.batchOutcome.failed).toHaveLength(1);
    expect(parsed.batchOutcome.failed[0].name).toBe('كنافة');
    expect(parsed.batchOutcome.action).toContain('أتريد إنشاءه/تصحيحه؟');
  });

  it('blocks the second identical read in one stretch and nudges instead (read-loop guard)', async () => {
    // الجلسة 2026-09-14: 15 بحثاً متطابقاً عن "كنافة" حتى استنفدت الخطوات.
    // الآن الاستدعاء الثاني المطابق (بلا كتابة بينهما) يحصل على نديج بدل تنفيذ.
    mocks.resolveTool.mockReturnValue(tool('read'));
    mocks.executeToolCall.mockResolvedValue({ ok: true, result: { matches: [], totalMatches: 0 } });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [
            { id: 'r1', name: 'test.read', arguments: { q: 'كنافة' } },
            { id: 'r2', name: 'test.read', arguments: { q: 'كنافة' } },
          ],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'غير موجود', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('ابحث');

    // استُدعيت الأداة مرة واحدة فقط — الثانية حصلت على نديج
    expect(mocks.executeToolCall).toHaveBeenCalledOnce();
    const history = (getChatEngine() as unknown as { history: Array<{ role: string; tool_call_id?: string; content?: string }> }).history;
    const nudged = history.find((m) => m.role === 'tool' && m.tool_call_id === 'r2');
    expect(nudged).toBeDefined();
    expect(String(nudged!.content)).toContain('DUPLICATE_READ_REPLAY');
    expect(String(nudged!.content)).toContain('Move to the next execution step');
  });

  it('re-executes a repeated read after a successful write changed the data', async () => {
    // القراءة بعد كتابة ناجحة مشروعة (رصيد جديد) — الحارس لا يحجبها.
    mocks.resolveTool.mockImplementation(((name: string) =>
      name === 'test.read' ? tool('read') : tool('write')) as typeof mocks.resolveTool);
    mocks.executeToolCall.mockResolvedValue({ ok: true, result: { matches: [], totalMatches: 0 } });
    mocks.complete
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'r1', name: 'test.read', arguments: { q: 'الشجاع' } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'w1', name: 'test.write', arguments: { amount: 500 } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          content: '',
          toolCalls: [{ id: 'r2', name: 'test.read', arguments: { q: 'الشجاع' } }],
          finishReason: 'tool_calls',
          usage: null,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { content: 'تم', toolCalls: [], finishReason: 'stop', usage: null },
      });

    await getChatEngine().send('ابحث ثم سدد');
    await getChatEngine().resolveConfirmation('w1', true);

    // القراءتان نفّذتا — الثانية بعد الكتابة (عداد الكتابة صفّر الحارس)
    const reads = mocks.executeToolCall.mock.calls.filter((c) => c[0] === 'test.read');
    expect(reads).toHaveLength(2);
    const history = (getChatEngine() as unknown as { history: Array<{ role: string; tool_call_id?: string; content?: string }> }).history;
    const second = history.find((m) => m.role === 'tool' && m.tool_call_id === 'r2');
    expect(second).toBeDefined();
    expect(String(second!.content)).not.toContain('DUPLICATE_READ_REPLAY');
  });
});
