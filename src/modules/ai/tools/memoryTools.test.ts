import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/modules/core/api', () => ({
  coreApi: {
    getSettings: vi.fn(),
    setSetting: vi.fn(),
  },
}));

import { coreApi } from '@/modules/core/api';
import { loadMemoryBlock, loadMemoryFacts, memoryTools } from './memoryTools';
import type { ToolContext } from '../types';

const ctx: ToolContext = { companyId: 'c1', userId: 'u1' };
const getSettings = vi.mocked(coreApi.getSettings);
const setSetting = vi.mocked(coreApi.setSetting);

function settingRow(key: string, value: string) {
  return { id: `s-${key}`, companyId: 'c1', key, value, category: 'ai_memory' };
}

/** C2: user-pinned long-term memory on the generic settings store. */
describe('memoryTools (C2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function tool(name: string) {
    const t = memoryTools.find((x) => x.name === name);
    if (!t) throw new Error(`tool missing: ${name}`);
    return t;
  }

  it('registers remember/recall/forget with contract-safe shape', () => {
    expect(memoryTools.map((t) => t.name)).toEqual(['ai.remember_fact', 'ai.recall_facts', 'ai.forget_fact']);
    for (const t of memoryTools) {
      expect(t.labelAr.trim()).toBeTruthy();
      expect(t.descriptionAr.trim()).toBeTruthy();
      expect(t.parameters?.type).toBe('object');
    }
    const remember = tool('ai.remember_fact');
    const forget = tool('ai.forget_fact');
    expect(remember.dangerLevel).toBe('write');
    expect(forget.dangerLevel).toBe('write');
    expect(typeof remember.summarizeArgs).toBe('function');
    expect(typeof forget.summarizeArgs).toBe('function');
    expect(tool('ai.recall_facts').dangerLevel).toBe('read');
  });

  it('remember validates length and refuses duplicates + overflow', async () => {
    const remember = tool('ai.remember_fact');
    await expect(remember.execute({ text: 'x' }, ctx)).resolves.toMatchObject({
      error: expect.stringContaining('قصير'),
    });
    await expect(remember.execute({ text: 'y'.repeat(501) }, ctx)).resolves.toMatchObject({
      error: expect.stringContaining('500'),
    });

    getSettings.mockResolvedValue({
      success: true,
      data: [settingRow('ai.memory.a', JSON.stringify({ text: 'المالك أحمد', createdAt: 't' }))],
    });
    await expect(remember.execute({ text: 'المالك أحمد' }, ctx)).resolves.toMatchObject({
      error: expect.stringContaining('مسبقاً'),
    });
    expect(setSetting).not.toHaveBeenCalled();

    const many = Array.from({ length: 100 }, (_, i) =>
      settingRow(`ai.memory.m${i}`, JSON.stringify({ text: `حقيقة ${i}`, createdAt: 't' })),
    );
    getSettings.mockResolvedValue({ success: true, data: many });
    await expect(remember.execute({ text: 'حقيقة جديدة تماماً' }, ctx)).resolves.toMatchObject({
      error: expect.stringContaining('ai.forget_fact'),
    });
  });

  it('remember writes namespaced JSON via coreApi.setSetting', async () => {
    getSettings.mockResolvedValue({ success: true, data: [] });
    setSetting.mockResolvedValue({ success: true });
    const out = (await tool('ai.remember_fact').execute({ text: 'العملة المعتمدة ر.ي' }, ctx)) as Record<string, unknown>;
    expect(out.saved).toBe(true);
    expect(typeof out.factId).toBe('string');
    expect(setSetting).toHaveBeenCalledOnce();
    const payload = setSetting.mock.calls[0][0];
    expect(payload.companyId).toBe('c1');
    expect(payload.category).toBe('ai_memory');
    expect(String(payload.key).startsWith('ai.memory.')).toBe(true);
    expect(JSON.parse(String(payload.value))).toMatchObject({ text: 'العملة المعتمدة ر.ي' });
  });

  it('recall lists live facts, skips tombstones and filters by query', async () => {
    getSettings.mockResolvedValue({
      success: true,
      data: [
        settingRow('ai.memory.a', JSON.stringify({ text: 'المالك أحمد', createdAt: 't1' })),
        settingRow('ai.memory.b', ''), // forgotten tombstone — invisible
        settingRow('ai.memory.c', 'not-json'), // corrupt — skipped, never crashes
        settingRow('other.key', 'x'), // foreign namespace — ignored
      ],
    });
    const all = (await tool('ai.recall_facts').execute({}, ctx)) as {
      facts: Array<{ id: string; text: string }>;
      totalFacts: number;
    };
    expect(all.totalFacts).toBe(1);
    expect(all.facts).toEqual([{ id: 'a', text: 'المالك أحمد', createdAt: 't1' }]);
    const filtered = (await tool('ai.recall_facts').execute({ query: 'غائب' }, ctx)) as { facts: unknown[] };
    expect(filtered.facts).toEqual([]);
  });

  it('forget by id erases content (tombstone, no PII left)', async () => {
    getSettings.mockResolvedValue({
      success: true,
      data: [settingRow('ai.memory.a', JSON.stringify({ text: 'سر قديم', createdAt: 't' }))],
    });
    setSetting.mockResolvedValue({ success: true });
    const out = (await tool('ai.forget_fact').execute({ id: 'a' }, ctx)) as Record<string, unknown>;
    expect(out.forgotten).toBe(true);
    const payload = setSetting.mock.calls[0][0];
    expect(payload.key).toBe('ai.memory.a');
    expect(payload.value).toBe('');
  });

  it('forget by text refuses on zero or ambiguous matches (no silent delete)', async () => {
    getSettings.mockResolvedValue({
      success: true,
      data: [
        settingRow('ai.memory.a', JSON.stringify({ text: 'خصم العميل 5%', createdAt: 't' })),
        settingRow('ai.memory.b', JSON.stringify({ text: 'خصم المورد 3%', createdAt: 't' })),
      ],
    });
    const amb = (await tool('ai.forget_fact').execute({ text: 'خصم' }, ctx)) as Record<string, unknown>;
    expect(amb.error).toContain('عدة حقائق');
    expect(amb.candidates).toHaveLength(2);
    expect(setSetting).not.toHaveBeenCalled();

    const none = await tool('ai.forget_fact').execute({ text: 'غير موجود' }, ctx);
    expect(none).toMatchObject({ error: expect.stringContaining('لا توجد') });

    const noArg = await tool('ai.forget_fact').execute({}, ctx);
    expect(noArg).toMatchObject({ error: expect.stringContaining('ai.recall_facts') });
  });

  it('loadMemoryFacts returns [] when the store is unreadable (best-effort)', async () => {
    getSettings.mockResolvedValue({ success: false, error: 'db down' });
    await expect(loadMemoryFacts('c1')).resolves.toEqual([]);
    getSettings.mockRejectedValue(new Error('db down'));
    await expect(loadMemoryFacts('c1')).resolves.toEqual([]);
  });

  it('loadMemoryBlock renders null when empty, capped block otherwise', async () => {
    getSettings.mockResolvedValue({ success: true, data: [] });
    await expect(loadMemoryBlock('c1')).resolves.toBeNull();
    getSettings.mockResolvedValue({
      success: true,
      data: [settingRow('ai.memory.a', JSON.stringify({ text: 'المالك أحمد', createdAt: 't' }))],
    });
    const block = await loadMemoryBlock('c1');
    expect(block).toContain('حقائق مثبتة');
    expect(block).toContain('المالك أحمد');
  });

  it('Phase-3: freshness is by createdAt, not key order (settings return key-ordered rows)', async () => {
    // Keys sort a..j but createdAt runs REVERSE — the freshest fact has the
    // lexicographically-first key. Old code sliced the key-ordered array.
    const rows = Array.from({ length: 10 }, (_, i) =>
      settingRow(
        `ai.memory.${String.fromCharCode(97 + i)}`,
        JSON.stringify({ text: `حقيقة رقم ${i}`, createdAt: `2026-01-${String(10 - i).padStart(2, '0')}T00:00:00.000Z` }),
      ),
    );
    getSettings.mockResolvedValue({ success: true, data: rows });
    const block = (await loadMemoryBlock('c1'))!;
    // Freshest (createdAt 2026-01-10, key 'a') must be injected…
    expect(block).toContain('حقيقة رقم 0');
    // …and the oldest (2026-01-01) falls outside the freshest-8 window.
    expect(block).not.toContain('حقيقة رقم 9');
    const facts = await loadMemoryFacts('c1');
    expect(facts[0].text).toBe('حقيقة رقم 9'); // sorted oldest first
    expect(facts[facts.length - 1].text).toBe('حقيقة رقم 0');
  });

  it('Phase-51: relevant OLD fact wins an inject slot over fresh irrelevant ones', async () => {
    // 10 facts: the discount policy is the OLDEST (outside freshest-8);
    // nine newer fillers crowd it out under the old selection.
    const rows = [
      settingRow('ai.memory.policy', JSON.stringify({ text: 'سياسة خصم العملاء الدائم خمسة بالمئة', createdAt: '2025-01-01T00:00:00.000Z' })),
      ...Array.from({ length: 9 }, (_, i) =>
        settingRow(
          `ai.memory.f${i}`,
          JSON.stringify({ text: `حقيقة عامة رقم ${i} عن أمور روتينية`, createdAt: `2026-02-${String(i + 1).padStart(2, '0')}T00:00:00.000Z` }),
        ),
      ),
    ];
    getSettings.mockResolvedValue({ success: true, data: rows });

    // Without userText: freshest-8 behavior is unchanged (policy evicted).
    const blind = (await loadMemoryBlock('c1'))!;
    expect(blind).not.toContain('سياسة خصم العملاء');

    // With the request text: the relevant policy fact is injected FIRST
    // (selected), freshest fill the remaining slots, cap still 8 lines.
    const aware = (await loadMemoryBlock('c1', undefined, 'ما نسبة خصم العملاء الدائم؟'))!;
    expect(aware).toContain('سياسة خصم العملاء الدائم خمسة بالمئة');
    const factLines = aware.split('\n').filter((l) => l.startsWith('- '));
    expect(factLines).toHaveLength(8);
  });

  it('Phase-3: ownership — facts inject only for their owner; legacy facts stay company-wide', async () => {
    getSettings.mockResolvedValue({
      success: true,
      data: [
        settingRow('ai.memory.mine', JSON.stringify({ text: 'حقيقة خاصة بي', createdAt: 't2', userId: 'u1' })),
        settingRow('ai.memory.other', JSON.stringify({ text: 'حقيقة زميل آخر', createdAt: 't3', userId: 'u2' })),
        settingRow('ai.memory.legacy', JSON.stringify({ text: 'حقيقة شركة قديمة', createdAt: 't1' })),
      ],
    });
    const forU1 = (await loadMemoryBlock('c1', 'u1'))!;
    expect(forU1).toContain('حقيقة خاصة بي');
    expect(forU1).toContain('حقيقة شركة قديمة');
    expect(forU1).not.toContain('حقيقة زميل آخر');

    // Forget by id refuses another user's fact; own fact still erasable.
    setSetting.mockResolvedValue({ success: true });
    const refused = await tool('ai.forget_fact').execute({ id: 'other' }, ctx);
    expect(refused).toMatchObject({ error: expect.stringContaining('لمستخدم آخر') });
    expect(setSetting).not.toHaveBeenCalled();
    const done = (await tool('ai.forget_fact').execute({ id: 'mine' }, ctx)) as Record<string, unknown>;
    expect(done.forgotten).toBe(true);
  });

  it('Phase-3: recall ranks by token relevance, newest breaks ties', async () => {
    getSettings.mockResolvedValue({
      success: true,
      data: [
        settingRow('ai.memory.a', JSON.stringify({ text: 'خصم العملاء الدائم خمسة بالمئة', createdAt: '2026-01-03T00:00:00.000Z' })),
        settingRow('ai.memory.b', JSON.stringify({ text: 'الخصم للموردين مختلف', createdAt: '2026-01-02T00:00:00.000Z' })),
        settingRow('ai.memory.c', JSON.stringify({ text: 'المالك أحمد', createdAt: '2026-01-04T00:00:00.000Z' })),
      ],
    });
    const out = (await tool('ai.recall_facts').execute({ query: 'خصم العملاء' }, ctx)) as { facts: Array<{ id: string }> };
    expect(out.facts.map((f) => f.id)).toEqual(['a', 'b']);
  });

  it('Phase-6: trigram blend ranks the adjacent phrase over a newer token-equal fact', async () => {
    getSettings.mockResolvedValue({
      success: true,
      data: [
        // Same tokens, scattered wording, NEWER createdAt — recency alone
        // would rank this first; trigram adjacency must outrank it.
        settingRow('ai.memory.b', JSON.stringify({ text: 'عملاء بلا خصم يستثنون من العرض', createdAt: '2026-01-05T00:00:00.000Z' })),
        settingRow('ai.memory.a', JSON.stringify({ text: 'خصم العملاء الدائم خمسة بالمئة', createdAt: '2026-01-01T00:00:00.000Z' })),
      ],
    });
    const out = (await tool('ai.recall_facts').execute({ query: 'خصم العملاء' }, ctx)) as { facts: Array<{ id: string }> };
    expect(out.facts.map((f) => f.id)).toEqual(['a', 'b']);
  });
});
