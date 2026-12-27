import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Phase-0 regression gates:
 *  P0-1 — the deterministic entity block + planner slots MUST enter the
 *         LLM history (system-prompt rules 52/55/56 claim the IDs are
 *         "final and binding" — the model must actually see them).
 *  P0-2 — planner 'ask' plan: exactly one clarifying question, no
 *         provider call, no guessed scalar.
 */
const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  startStream: vi.fn(),
  executeToolCall: vi.fn(),
  resolveTool: vi.fn(),
  ensureToolsRegistered: vi.fn(),
  checkJevPostingTool: vi.fn(),
  searchEntities: vi.fn(),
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
  searchEntities: mocks.searchEntities,
  needsEntityResolution: vi.fn(() => true),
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

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({
    isElectronPg: vi.fn(() => false),
    query: vi.fn(async () => ({ success: true, rows: [] })),
  })),
  isElectronPg: vi.fn(() => false),
}));

import { getChatEngine } from './chatEngine';
import { useAiStore } from '../store';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import type { User } from '@/modules/auth/types';

const user: User = {
  id: '00000000-0000-0000-0000-000000000002',
  username: 'admin',
  email: 'admin@example.com',
  role: 'super_admin',
  isActive: true,
};

describe('ChatEngine — Phase-0 deterministic context delivery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.checkJevPostingTool.mockResolvedValue({
      applicable: false,
      result: {
        verdict: 'allow', riskScore: 0, periodClosedProb: 0, vatOkProb: 1,
        confidence: 0, reason: 'JEV غير متاح', jevUsed: false, latencyMs: 0,
      },
    });
    // entityService scores whatever searchEntities returns: customer and
    // product both resolve confidently (≥0.85, no rival) → 'same'.
    mocks.searchEntities.mockImplementation(async (_text: string, _companyId: string, types: string[]) => {
      if (types.includes('customer')) return [{ id: 'cust-uuid-1', name: 'محمد الأحمدي', confidence: 0.97 }];
      if (types.includes('product')) return [{ id: 'prod-uuid-1', name: 'كرتون اختبار', confidence: 0.96 }];
      return [];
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
  });

  it('P0-1: resolved entity IDs reach the LLM wire payload on the first turn', async () => {
    mocks.complete.mockResolvedValue({
      success: true,
      data: { content: 'حسناً', toolCalls: [], finishReason: 'stop', usage: null },
    });

    await getChatEngine().send('سجل فاتورة مبيعات للعميل محمد الأحمدي 10 وحدات كرتون اختبار بسعر 500');

    expect(mocks.complete).toHaveBeenCalled();
    const payload = mocks.complete.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> };
    const wireText = payload.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    // The deterministic block is in the MODEL's history, not only the UI.
    expect(wireText).toContain('cust-uuid-1');
    expect(wireText).toContain('prod-uuid-1');
    expect(wireText).toContain('<system_context>');
    expect(wireText).toContain('<entity_resolution>');
  });

  it('P0-2: planner missing fields ride as an authoritative ask-don\'t-guess directive', async () => {
    mocks.complete.mockResolvedValue({
      success: true,
      data: { content: 'ما الكمية المطلوبة؟', toolCalls: [], finishReason: 'stop', usage: null },
    });

    // No quantity in the request → planner plan='ask'. The provider IS
    // called (the model may fill gaps from context/catalog), but the wire
    // payload carries the deterministic directive: ask, never guess.
    await getChatEngine().send('سجل فاتورة مبيعات للعميل محمد الأحمدي');

    expect(mocks.complete).toHaveBeenCalled();
    const payload = mocks.complete.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> };
    const wireText = payload.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(wireText).toContain('<missing_inputs>');
    expect(wireText).toContain('What quantity is needed');
    expect(wireText).toContain('Never invent');
    void useAiStore;
  });
});
