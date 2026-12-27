import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolContext, ToolDefinition } from '../types';

vi.mock('../entityResolver', () => ({
  searchEntities: vi.fn(),
}));

const toolsMap = new Map<string, ToolDefinition>();
vi.mock('../tools/registry', () => ({
  getTool: (name: string) => toolsMap.get(name),
  registerTool: (t: ToolDefinition) => toolsMap.set(t.name, t),
}));

import { searchEntities } from '../entityResolver';
import { resolveWriteEntityArgs, formatUnresolvedEntitiesForModel } from './entityArgResolver';

const mockedSearch = vi.mocked(searchEntities);
const ctx: ToolContext = { companyId: 'co1', userId: 'u1' };

function fakeTool(name: string, props: Record<string, unknown> = {}): ToolDefinition {
  return {
    name,
    labelAr: name,
    descriptionAr: name,
    permission: 'sales.create',
    dangerLevel: 'write',
    parameters: { type: 'object', properties: props },
    execute: async () => ({}),
  };
}

const U_C1 = '11111111-1111-4111-8111-111111111111';
const U_C2 = '22222222-2222-4222-8222-222222222222';
const U_P1 = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  toolsMap.clear();
  vi.clearAllMocks();
});

describe('entityArgResolver — pre-card write entity resolution', () => {
  it('passes valid UUIDs and {{ref}} batch placeholders through untouched (zero searches)', async () => {
    toolsMap.set('sales.create_invoice', fakeTool('sales.create_invoice'));
    const args = { customerId: U_C1, ref: '{{cust.id}}' };
    const res = await resolveWriteEntityArgs('sales.create_invoice', args, ctx);
    expect(res.args.customerId).toBe(U_C1);
    expect(res.unresolved).toEqual([]);
    expect(mockedSearch).not.toHaveBeenCalled();
  });

  it('resolves an unambiguous partial customer name to UUID before card creation', async () => {
    toolsMap.set('sales.create_invoice', fakeTool('sales.create_invoice'));
    mockedSearch.mockResolvedValue([{ type: 'customer', id: U_C1, name: 'محمد الأحمدي', confidence: 0.93, labelAr: 'عميل' }] as never);
    const res = await resolveWriteEntityArgs('sales.create_invoice', { customerId: 'الأحمدي' }, ctx);
    expect(res.args.customerId).toBe(U_C1);
    expect(res.unresolved).toEqual([]);
  });

  it('refuses ambiguous twin names and never guesses a customer ID', async () => {
    toolsMap.set('sales.create_invoice', fakeTool('sales.create_invoice'));
    mockedSearch.mockResolvedValue([
      { type: 'customer', id: U_C1, name: 'محمد أحمد', confidence: 0.91, code: 'C-1', labelAr: 'عميل' },
      { type: 'customer', id: U_C2, name: 'محمد أحمد', confidence: 0.9, code: 'C-2', labelAr: 'عميل' },
    ] as never);
    const res = await resolveWriteEntityArgs('sales.create_invoice', { customerId: 'محمد' }, ctx);
    expect(res.args.customerId).toBe('محمد'); // untouched — NOT guessed
    expect(res.unresolved).toHaveLength(1);
    expect(res.unresolved[0].status).toBe('ambiguous');
    expect(formatUnresolvedEntitiesForModel(res.unresolved)).toContain('C-2');
  });

  it('resolves lines[].productId by SKU code and fills productId from productName alias', async () => {
    toolsMap.set('sales.create_invoice', fakeTool('sales.create_invoice'));
    mockedSearch.mockImplementation(async (q) => [
      { type: 'product', id: U_P1, name: `منتج ${String(q)}`, code: 'PRD-9', confidence: 0.99, labelAr: 'منتج' },
    ] as never);
    const res = await resolveWriteEntityArgs(
      'sales.create_invoice',
      { lines: [{ productId: 'PRD-9', quantity: 2 }, { productName: 'عصير مانجو', quantity: 1 }] },
      ctx,
    );
    expect(res.unresolved).toEqual([]);
    expect((res.args.lines as Array<{ productId: string }>)[0].productId).toBe(U_P1);
    expect((res.args.lines as Array<{ productId: string }>)[1].productId).toBe(U_P1);
  });

  it('resolves journal entries[].accountId passed as a human account name', async () => {
    toolsMap.set('accounting.create_journal_entry', fakeTool('accounting.create_journal_entry'));
    const U_A1 = '44444444-4444-4444-8444-444444444444';
    mockedSearch.mockResolvedValue([{ type: 'account', id: U_A1, name: 'الصندوق الرئيسي', confidence: 0.99, labelAr: 'حساب' }] as never);
    const res = await resolveWriteEntityArgs(
      'accounting.create_journal_entry',
      { entries: [{ accountId: 'الصندوق', debit: 100 }, { accountName: 'الصندوق', credit: 100 }] },
      ctx,
    );
    expect(res.unresolved).toEqual([]);
    expect((res.args.entries as Array<{ accountId: string }>).every((e) => e.accountId === U_A1)).toBe(true);
  });

  it('resolves nested ai.enqueue_batch item entity references per item tool', async () => {
    toolsMap.set('ai.enqueue_batch', fakeTool('ai.enqueue_batch'));
    toolsMap.set('sales.create_invoice', fakeTool('sales.create_invoice'));
    mockedSearch.mockResolvedValue([{ type: 'customer', id: U_C1, name: 'أحمد', confidence: 0.99, labelAr: 'عميل' }] as never);
    const res = await resolveWriteEntityArgs(
      'ai.enqueue_batch',
      { items: [{ tool: 'sales.create_invoice', args: { customerId: 'أحمد' } }] },
      ctx,
    );
    expect(res.unresolved).toEqual([]);
    const items = res.args.items as Array<{ args: { customerId: string } }>;
    expect(items[0].args.customerId).toBe(U_C1);
  });
});
