import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/utils/auditLogger', () => ({
  logAudit: vi.fn(() => Promise.resolve()),
}));

import { validateToolArgs } from './argValidator';
import { executeToolCall } from './toolExecutor';
import { registerTool, clearToolRegistry } from '../tools/registry';
import { useAuthStore } from '@/modules/auth/store';
import type { ToolDefinition } from '../types';
import type { User } from '@/modules/auth/types';

const adminUser: User = { id: '1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };

describe('validateToolArgs (Phase-1 schema gate)', () => {
  const schema = {
    type: 'object',
    properties: {
      customerId: { type: 'string' },
      amount: { type: 'number' },
      lines: { type: 'array' },
      paymentType: { type: 'string', enum: ['cash', 'credit'] },
      meta: { type: 'object' },
    },
    required: ['customerId', 'amount'],
  };

  it('passes a well-formed call, including alias/extra keys and numeric strings', () => {
    expect(validateToolArgs(schema, { customerId: 'c1', amount: 500, lines: [], nameAr: 'x' })).toEqual([]);
    expect(validateToolArgs(schema, { customerId: 'c1', amount: '500' })).toEqual([]);
  });

  it('accepts Arabic-Indic digit numbers (same parser as the sanitizer, 2026-12-12)', () => {
    expect(validateToolArgs(schema, { customerId: 'c1', amount: '١٢٠٠' })).toEqual([]);
    expect(validateToolArgs(schema, { customerId: 'c1', amount: '12,5' })).toEqual([]);
  });

  it('enum compare tolerates digits/case/space noise', () => {
    expect(validateToolArgs(schema, { customerId: 'c1', amount: 1, paymentType: ' CASH ' })).toEqual([]);
  });

  it('flags declared bounds (minimum/maximum/maxLength/maxItems)', () => {
    const bounded = {
      type: 'object',
      properties: {
        qty: { type: 'number', minimum: 1, maximum: 100 },
        name: { type: 'string', maxLength: 3 },
        tags: { type: 'array', maxItems: 2 },
      },
    };
    expect(validateToolArgs(bounded, { qty: 0 }).join(' ')).toContain('qty');
    expect(validateToolArgs(bounded, { qty: 101 }).join(' ')).toContain('qty');
    expect(validateToolArgs(bounded, { qty: 50, name: 'abcd' }).join(' ')).toContain('name');
    expect(validateToolArgs(bounded, { qty: 50, tags: [1, 2, 3] }).join(' ')).toContain('tags');
    expect(validateToolArgs(bounded, { qty: 50, name: 'abc', tags: [1] })).toEqual([]);
  });

  it('flags missing required fields', () => {
    const issues = validateToolArgs(schema, { lines: [] });
    expect(issues.join(' ')).toContain('customerId');
    expect(issues.join(' ')).toContain('amount');
  });

  it('flags enum violations with the allowed values', () => {
    const issues = validateToolArgs(schema, { customerId: 'c1', amount: 1, paymentType: 'barter' });
    expect(issues.join(' ')).toContain('paymentType');
    expect(issues.join(' ')).toContain('cash');
  });

  it('flags container/scalar clashes but not coercible scalars', () => {
    expect(validateToolArgs(schema, { customerId: 'c1', amount: 1, lines: 'x' }).join(' ')).toContain('lines');
    expect(validateToolArgs(schema, { customerId: 'c1', amount: true }).join(' ')).toContain('amount');
    expect(validateToolArgs(schema, { customerId: { id: 'c1' }, amount: 1 }).join(' ')).toContain('customerId');
    expect(validateToolArgs(schema, { customerId: 'c1', amount: 1, meta: [] }).join(' ')).toContain('meta');
    // number-for-string is coercible — not an issue.
    expect(validateToolArgs(schema, { customerId: 42, amount: 1 })).toEqual([]);
  });

  it('Phase-5 nested: validates array line items with indexed paths', () => {
    const nested = {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              quantity: { type: 'number' },
              unitPrice: { type: 'number' },
              productId: { type: 'string' },
            },
            required: ['productId', 'quantity'],
          },
        },
      },
      required: ['lines'],
    };
    expect(validateToolArgs(nested, { lines: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] })).toEqual([]);
    const badQty = validateToolArgs(nested, { lines: [{ productId: 'p1', quantity: 'كثير' }] });
    expect(badQty.join(' ')).toContain('lines[0].quantity');
    const missing = validateToolArgs(nested, { lines: [{ quantity: 1 }] });
    expect(missing.join(' ')).toContain('lines[0].productId');
    const badSecond = validateToolArgs(nested, {
      lines: [
        { productId: 'p1', quantity: 1 },
        { productId: { bad: true }, quantity: 2 },
      ],
    });
    expect(badSecond.join(' ')).toContain('lines[1].productId');
  });

  it('ignores malformed/non-object schemas instead of throwing', () => {
    expect(validateToolArgs(null, {})).toEqual([]);
    expect(validateToolArgs({ type: 'function' }, {})).toEqual([]);
    expect(validateToolArgs(undefined, { a: 1 })).toEqual([]);
  });
});

describe('executeToolCall schema gate integration', () => {
  beforeEach(() => {
    clearToolRegistry();
    useAuthStore.getState().logout();
    vi.clearAllMocks();
  });

  function toolWithSchema(execute: ToolDefinition['execute']): ToolDefinition {
    return {
      name: 'test.schema',
      labelAr: 'أداة مخطط',
      descriptionAr: 'وصف',
      permission: 'sales.view',
      dangerLevel: 'read',
      parameters: {
        type: 'object',
        properties: {
          customerId: { type: 'string' },
          amount: { type: 'number' },
        },
        required: ['customerId', 'amount'],
      },
      execute,
    };
  }

  it('rejects a call missing required args WITHOUT executing', async () => {
    useAuthStore.getState().login(adminUser);
    const execute = vi.fn(async () => ({ ok: true }));
    registerTool(toolWithSchema(execute));
    const outcome = await executeToolCall('test.schema', { customerId: 'c1' }, { companyId: 'co1', userId: 'u1' });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('وسائط غير صالحة');
    expect(outcome.error).toContain('amount');
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes when args satisfy the schema', async () => {
    useAuthStore.getState().login(adminUser);
    const execute = vi.fn(async () => ({ ok: true }));
    registerTool(toolWithSchema(execute));
    const outcome = await executeToolCall('test.schema', { customerId: 'c1', amount: 10 }, { companyId: 'co1', userId: 'u1' });
    expect(outcome.ok).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
  });
});
