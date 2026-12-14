import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Phase-24 post gate — enforcement paths:
 *  1. executeToolCall refuses posting tools without ctx.postRequested
 *     (the batch-worker backstop) and forces posted-status creates to draft.
 *  2. runToolCallsStage refuses posting calls BEFORE cards (tool result,
 *     loop continues with draft calls).
 *  3. Batch worker stamps the PERSISTED intent and refuses posting items.
 */

vi.mock('../jev/jevPostingGuard', () => ({
  checkJevPostingTool: vi.fn(async () => ({ result: { verdict: 'ok' } })),
  isPostingGuardBlocked: () => false,
  postingBadge: () => '',
}));

vi.mock('@/core/utils/auditLogger', () => ({
  logAudit: vi.fn(() => Promise.resolve()),
}));

import { executeToolCall } from './toolExecutor';
import { registerTool, registerTools, clearToolRegistry } from '../tools/registry';
import { runToolCallsStage } from './runToolCalls';
import { useAuthStore } from '@/modules/auth/store';
import type { ToolDefinition } from '../types';
import type { User } from '@/modules/auth/types';

// canExecute gates through the auth store — sign in an admin like
// toolExecutor.test.ts does (permissions are store-derived, not ctx).
const adminUser: User = { id: 'u1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };

const postTool: ToolDefinition = {
  name: 'sales.post_invoice',
  labelAr: 'ترحيل',
  descriptionAr: 'يرحّل',
  permission: 'sales.post',
  dangerLevel: 'post',
  parameters: { type: 'object', properties: { invoiceId: { type: 'string' } }, required: ['invoiceId'] },
  execute: vi.fn(async () => ({ posted: true })),
  summarizeArgs: () => 'ترحيل',
};

const createTool: ToolDefinition = {
  name: 'sales.create_invoice',
  labelAr: 'إنشاء',
  descriptionAr: 'ينشئ',
  permission: 'sales.create',
  dangerLevel: 'write',
  parameters: {
    type: 'object',
    properties: { status: { type: 'string' }, customerId: { type: 'string' } },
  },
  execute: vi.fn(async (a: Record<string, unknown>) => ({ created: true, status: a.status })),
  summarizeArgs: () => 'إنشاء',
};

const readTool: ToolDefinition = {
  name: 'sales.get_invoices',
  labelAr: 'قراءة',
  descriptionAr: 'يقرأ',
  permission: 'sales.view',
  dangerLevel: 'read',
  parameters: { type: 'object', properties: {} },
  execute: vi.fn(async () => ({ rows: [] })),
};

beforeEach(() => {
  vi.clearAllMocks();
  clearToolRegistry();
  useAuthStore.getState().login(adminUser);
  registerTools([postTool, createTool, readTool]);
});

const ctx = { companyId: 'c1', userId: 'u1' };

describe('executeToolCall post gate', () => {
  it('refuses a posting tool when postRequested is absent', async () => {
    const out = await executeToolCall('sales.post_invoice', { invoiceId: 'x' }, ctx);
    expect(out.ok).toBe(false);
    expect(String(out.error)).toContain('الترحيل ممنوع');
    expect(postTool.execute).not.toHaveBeenCalled();
  });

  it('refuses a posting tool when postRequested is false', async () => {
    const out = await executeToolCall('sales.post_invoice', { invoiceId: 'x' }, { ...ctx, postRequested: false });
    expect(out.ok).toBe(false);
    expect(postTool.execute).not.toHaveBeenCalled();
  });

  it('allows a posting tool when the user explicitly requested posting', async () => {
    const out = await executeToolCall('sales.post_invoice', { invoiceId: 'x' }, { ...ctx, postRequested: true });
    expect(out.ok).toBe(true);
    expect(postTool.execute).toHaveBeenCalledTimes(1);
  });

  it('forces posted-status creates down to draft without intent', async () => {
    const out = await executeToolCall('sales.create_invoice', { customerId: 'c', status: 'posted' }, ctx);
    expect(out.ok).toBe(true);
    const seenArgs = (createTool.execute as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(seenArgs.status).toBe('draft');
  });

  it('leaves posted-status creates alone WITH explicit intent', async () => {
    const out = await executeToolCall('sales.create_invoice', { customerId: 'c', status: 'posted' }, { ...ctx, postRequested: true });
    expect(out.ok).toBe(true);
    const seenArgs = (createTool.execute as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(seenArgs.status).toBe('posted');
  });
});

function makeDeps(overrides: Record<string, unknown> = {}) {
  const toolResults: Array<{ id: string; content: string }> = [];
  const cards: unknown[] = [];
  const deps = {
    companyId: 'c1',
    ctx: { ...ctx },
    currentEpoch: () => 0,
    touchProgress: vi.fn(),
    advertiseToolName: vi.fn(),
    getReadCacheEntry: () => undefined,
    setReadCacheEntry: vi.fn(),
    writeCounter: () => 0,
    addZeroResultSearches: () => 0,
    pushHistory: vi.fn(),
    pushToolResultAfterPartner: (id: string, content: string) => { toolResults.push({ id, content }); },
    addMessage: vi.fn(() => 'm1'),
    updateToolCall: vi.fn(),
    failedWriteAttemptCount: () => 0,
    registerFailedWriteAttempt: vi.fn(),
    clearPendingWriteCalls: vi.fn(),
    pushPendingWriteCall: (p: unknown) => { cards.push(p); },
    ledger: {
      findDuplicateName: () => null,
      hasCompletedKey: () => false,
    },
    ...overrides,
  };
  return { deps: deps as never, toolResults, cards };
}

const tcPost = { id: 'call-post', name: 'sales.post_invoice', arguments: { invoiceId: 'x' } } as never;
const tcCreate = { id: 'call-create', name: 'sales.create_invoice', arguments: { customerId: 'c' } } as never;

describe('runToolCallsStage post gate', () => {
  it('refuses the posting call as a tool result and CONTINUES the loop', async () => {
    const { deps, toolResults, cards } = makeDeps();
    const cont = await runToolCallsStage(deps, [tcPost], 0);
    expect(cont).toBe(true);
    expect(cards).toHaveLength(0);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].content).toContain('الترحيل ممنوع');
  });

  it('cards the draft-create sibling while refusing only the posting call', async () => {
    const { deps, toolResults, cards } = makeDeps();
    const cont = await runToolCallsStage(deps, [tcCreate, tcPost], 0);
    expect(cont).toBe(false); // stopped for confirmation of the write card
    expect(cards).toHaveLength(1);
    expect(toolResults.some((r) => r.content.includes('الترحيل ممنوع'))).toBe(true);
  });

  it('allows the posting call when explicit intent is stamped', async () => {
    const { deps, toolResults, cards } = makeDeps({ ctx: { ...ctx, postRequested: true } });
    const cont = await runToolCallsStage(deps, [tcPost], 0);
    expect(cont).toBe(false);
    expect(cards).toHaveLength(1);
    expect(toolResults).toHaveLength(0);
  });

  it('refuses an enqueue_batch carrying posting items (whole call)', async () => {
    const enqueueDef: ToolDefinition = {
      name: 'ai.enqueue_batch', labelAr: 'دفعة', descriptionAr: 'دفعة',
      permission: 'ai.use', dangerLevel: 'write',
      parameters: { type: 'object', properties: { items: { type: 'array' } } },
      execute: vi.fn(async () => ({ batchId: 'b1' })),
      summarizeArgs: () => 'دفعة',
    };
    registerTool([enqueueDef]);
    const { deps, cards } = makeDeps();
    const tcEnq = {
      id: 'call-enq', name: 'ai.enqueue_batch',
      arguments: { items: [{ tool: 'sales.create_invoice', args: {} }, { tool: 'sales.post_invoice', args: {} }] },
    } as never;
    const cont = await runToolCallsStage(deps, [tcEnq], 0);
    expect(cont).toBe(true);
    expect(cards).toHaveLength(0);
  });
});
