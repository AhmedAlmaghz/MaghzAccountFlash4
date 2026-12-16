import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn().mockResolvedValue({ success: true, rows: [] }),
  // The adapter module also exports isElectronPg (transport selection).
  // These tests drive the adapter fallback, so it answers false.
  isElectronPg: vi.fn(() => false),
}));

vi.mock('../tools/registry', () => ({
  getVisibleTools: () => [
    { name: 'sales.create_invoice', descriptionAr: '', labelAr: '', permission: 'sales.create', dangerLevel: 'write', parameters: {}, execute: async () => ({}) },
    { name: 'purchases.create_invoice', descriptionAr: '', labelAr: '', permission: 'purchases.create', dangerLevel: 'write', parameters: {}, execute: async () => ({}) },
    { name: 'inventory.create_product', descriptionAr: '', labelAr: '', permission: 'inventory.create', dangerLevel: 'write', parameters: {}, execute: async () => ({}) },
    { name: 'hr.create_employee', descriptionAr: '', labelAr: '', permission: 'hr.create', dangerLevel: 'write', parameters: {}, execute: async () => ({}) },
    { name: 'search.customers', descriptionAr: '', labelAr: '', permission: 'sales.view', dangerLevel: 'read', parameters: {}, execute: async () => ({}) },
    { name: 'app.navigate', descriptionAr: '', labelAr: '', permission: 'sales.view', dangerLevel: 'read', parameters: {}, execute: async () => ({}) },
  ],
}));

vi.mock('./jevConfig', () => ({
  getJevConfig: vi.fn().mockResolvedValue({ enabled: false, apiKey: null, routerEnabled: false, guardEnabled: false, model: 'jev-latest', baseUrl: 'https://api.typesafe.ai' }),
  JEV_DEFAULT_MODEL: 'jev-latest',
  JEV_DEFAULT_BASE_URL: 'https://api.typesafe.ai',
  JEV_SETTINGS_KEYS: {},
}));

vi.mock('./jevClient', () => ({
  jevSystemOne: vi.fn().mockResolvedValue(null),
}));

import { jevRouteToolsForCycle, clearRouterCache, type JevRouteAnswer } from './jevToolRouter';

function userMsg(text: string) {
  return { role: 'user' as const, content: text };
}

describe('jevToolRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRouterCache();
  });

  it('falls back to legacy when JEV disabled', async () => {
    const routed = await jevRouteToolsForCycle('c1', [userMsg('مرحبا')]);
    expect(routed.jevUsed).toBe(false);
    expect(routed.intent).toBe('fallback');
    expect(routed.tools.length).toBeGreaterThan(0);
  });

  it('falls back gracefully on JEV failure', async () => {
    const { jevSystemOne } = await import('./jevClient');
    vi.mocked(jevSystemOne).mockResolvedValue(null);
    // Force enabled config
    const { getJevConfig } = await import('./jevConfig');
    vi.mocked(getJevConfig).mockResolvedValue({
      enabled: true, apiKey: 'ts_test', routerEnabled: true, guardEnabled: false, model: 'jev-latest', baseUrl: 'https://api.typesafe.ai',
    });
    const routed = await jevRouteToolsForCycle('c1', [userMsg('أنشئ فاتورة بيع')]);
    // jevSystemOne returns null → fallback, but jevUsed should be false (not consulted successfully)
    expect(routed.tools.length).toBeGreaterThan(0);
  });

  it('routes via JEV when intent is high confidence', async () => {
    const { getJevConfig } = await import('./jevConfig');
    vi.mocked(getJevConfig).mockResolvedValue({
      enabled: true, apiKey: 'ts_test', routerEnabled: true, guardEnabled: false, model: 'jev-latest', baseUrl: 'https://api.typesafe.ai',
    });
    const { jevSystemOne } = await import('./jevClient');
    vi.mocked(jevSystemOne).mockResolvedValue({
      model: 'jev-1.13.0',
      answers: {
        intent: { type: 'choice', choice: 'sales', confidence: 0.92, probabilities: { sales: 0.92, purchases: 0.03, inventory: 0.02, other: 0.03 } },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    } as unknown as Awaited<ReturnType<typeof jevSystemOne>>);

    const routed = await jevRouteToolsForCycle('c1', [userMsg('أنشئ فاتورة بيع لشركة الأمل')]);
    expect(routed.jevUsed).toBe(true);
    expect(routed.intent).toBe('sales');
    expect(routed.confidence).toBeGreaterThan(0.85);
    expect(routed.tools.some((t) => t.name.startsWith('sales.'))).toBe(true);
  });

  it('reuses the per-send cache on identical turns (zero second JEV call)', async () => {
    const { getJevConfig } = await import('./jevConfig');
    vi.mocked(getJevConfig).mockResolvedValue({
      enabled: true, apiKey: 'ts_test', routerEnabled: true, guardEnabled: false, model: 'jev-latest', baseUrl: 'https://api.typesafe.ai',
    });
    const { jevSystemOne } = await import('./jevClient');
    vi.mocked(jevSystemOne).mockResolvedValue({
      model: 'jev-1.13.0',
      answers: {
        intent: { type: 'choice', choice: 'sales', confidence: 0.9, probabilities: { sales: 0.9, other: 0.1 } },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    } as unknown as Awaited<ReturnType<typeof jevSystemOne>>);

    const msgs = [userMsg('تقرير مبيعات الشهر')];
    const first = await jevRouteToolsForCycle('c1', msgs);
    const second = await jevRouteToolsForCycle('c1', msgs);
    expect(first.jevUsed).toBe(true);
    expect(first.cached).not.toBe(true);
    expect(second.cached).toBe(true);
    expect(vi.mocked(jevSystemOne)).toHaveBeenCalledTimes(1);
    expect(second.tools.map((t) => t.name)).toEqual(first.tools.map((t) => t.name));
  });

  it('Phase-42 cache key is company-scoped: same text in another company re-asks', async () => {
    const { getJevConfig } = await import('./jevConfig');
    vi.mocked(getJevConfig).mockResolvedValue({
      enabled: true, apiKey: 'ts_test', routerEnabled: true, guardEnabled: false, model: 'jev-latest', baseUrl: 'https://api.typesafe.ai',
    });
    const { jevSystemOne } = await import('./jevClient');
    vi.mocked(jevSystemOne).mockResolvedValue({
      model: 'jev-1.13.0',
      answers: { intent: { type: 'choice', choice: 'sales', confidence: 0.9, probabilities: { sales: 0.9, other: 0.1 } } },
      usage: { input_tokens: 100, output_tokens: 0 },
    } as unknown as Awaited<ReturnType<typeof jevSystemOne>>);

    const msgs = [userMsg('تقرير مبيعات الشهر')];
    const first = await jevRouteToolsForCycle('c1', msgs);
    const otherCompany = await jevRouteToolsForCycle('c2', msgs);
    expect(first.cached).not.toBe(true);
    expect(otherCompany.cached).not.toBe(true);
    expect(vi.mocked(jevSystemOne)).toHaveBeenCalledTimes(2);
  });

  it('Phase-42 prefetched preamble answer: selection runs with no config gate and no network call', async () => {
    const { jevSystemOne } = await import('./jevClient');
    vi.mocked(jevSystemOne).mockClear();
    // Config mock still reports disabled (beforeEach default) — a
    // prefetched answer has already passed the preamble's gate.
    const answer: JevRouteAnswer = {
      choice: 'sales',
      confidence: 0.93,
      probabilities: { sales: 0.93, other: 0.07 },
      usage: { inputTokens: 555, outputTokens: 0, costUsd: 0.02, reported: true },
    };
    const routed = await jevRouteToolsForCycle('c1', [userMsg('أنشئ فاتورة بيع')], new Set(), answer);
    expect(jevSystemOne).not.toHaveBeenCalled();
    expect(routed.jevUsed).toBe(true);
    expect(routed.intent).toBe('sales');
    expect(routed.confidence).toBe(0.93);
    expect(routed.usage?.inputTokens).toBe(555);
    expect(routed.tools.some((t) => t.name.startsWith('sales.'))).toBe(true);
  });
});
