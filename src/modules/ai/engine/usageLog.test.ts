import { describe, it, expect, vi } from 'vitest';
import { persistUsageLog, type UsageLogAdapter } from './usageLog';

function fakeAdapter(result: { success: boolean; error?: string } = { success: true }) {
  const query = vi.fn(async () => result);
  return { query, adapter: { query } as unknown as UsageLogAdapter };
}

const base = {
  companyId: 'c1',
  userId: 'u1',
  providerHost: 'generativelanguage.googleapis.com',
  promptTokens: 120,
  completionTokens: 40,
  totalTokens: 160,
};

describe('persistUsageLog (Phase-3 durable ledger)', () => {
  it('inserts one row with token counts and failover provenance', async () => {
    const { query, adapter } = fakeAdapter();
    const ok = await persistUsageLog({ ...base, sessionId: 's1', failoverFrom: 'api.openai.com' }, adapter);
    expect(ok).toBe(true);
    expect(query).toHaveBeenCalledOnce();
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('INSERT INTO ai_usage_log');
    expect(params).toEqual(['c1', 'u1', 's1', 'generativelanguage.googleapis.com', null, 120, 40, 160, 1, 'api.openai.com']);
  });

  it('derives total from parts when total is 0/missing', async () => {
    const { query, adapter } = fakeAdapter();
    await persistUsageLog({ ...base, totalTokens: 0 }, adapter);
    const params = query.mock.calls[0][1] as unknown[];
    expect(params[7]).toBe(160);
  });

  it('refuses without identity (no query issued)', async () => {
    const { query, adapter } = fakeAdapter();
    expect(await persistUsageLog({ ...base, companyId: '' }, adapter)).toBe(false);
    expect(await persistUsageLog({ ...base, userId: '' }, adapter)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('never throws when the insert fails', async () => {
    const { adapter } = fakeAdapter({ success: false, error: 'db down' });
    await expect(persistUsageLog(base, adapter)).resolves.toBe(false);
    const throwing: UsageLogAdapter = {
      query: vi.fn(async () => { throw new Error('boom'); }),
    };
    await expect(persistUsageLog(base, throwing)).resolves.toBe(false);
  });
});
