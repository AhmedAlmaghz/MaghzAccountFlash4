import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmMessage } from '../types';

const mocks = vi.hoisted(() => ({
  jevRoute: vi.fn(),
  kwRoute: vi.fn(),
  getVisibleTools: vi.fn(),
}));

vi.mock('../jev/jevToolRouter', () => ({ jevRouteToolsForCycle: mocks.jevRoute }));
vi.mock('./toolRouter', () => ({ routeToolsForCycle: mocks.kwRoute, MAX_ADVERTISED_TOOLS: 48 }));
vi.mock('../tools/registry', () => ({
  getVisibleTools: mocks.getVisibleTools,
  toLlmTools: (defs: { name: string }[]) => defs.map((d) => ({ function: { name: d.name } })),
}));

import { routeCycleTools, ensurePlannedToolAdvertised, type ToolRoutingDeps } from './toolRouting';
import { getJevMetrics, clearJevMetrics } from '../jev/jevMetrics';

function fakeDeps(overrides: Partial<ToolRoutingDeps> = {}): ToolRoutingDeps {
  return {
    companyId: 'co1',
    getHistory: () => [{ role: 'user', content: 'سجل فاتورة للعميل أحمد' } as LlmMessage],
    getPlannedWriteTool: () => null,
    extraAdvertisedTools: () => new Set<string>(),
    touchProgress: vi.fn(),
    ...overrides,
  };
}

const names = (tools: { function: { name: string } }[]) => tools.map((t) => t.function.name);

describe('routeCycleTools flow (Phase-15 extraction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearJevMetrics();
    mocks.getVisibleTools.mockReturnValue([
      { name: 'sales.create_invoice' },
      { name: 'a.tool' },
      { name: 'b.tool' },
    ]);
    mocks.jevRoute.mockResolvedValue({
      jevUsed: true, intent: 'sales', confidence: 0.9, cached: false, dropped: 0,
      tools: [{ name: 'a.tool' }],
    });
    mocks.kwRoute.mockReturnValue({
      tools: [{ name: 'b.tool' }], dropped: 0, routedByIntent: 'sales',
    });
  });

  it('JEV routed (uncached): hybrid union of keyword + JEV tools served, honest metric', async () => {
    const out = await routeCycleTools(fakeDeps());
    expect(names(out)).toEqual(['b.tool', 'a.tool']);
    expect(mocks.jevRoute).toHaveBeenCalledWith('co1', expect.anything(), expect.any(Set), null);
    const metric = getJevMetrics().find((m) => m.label === 'router');
    expect(metric?.jevUsed).toBe(true);
    expect(metric?.intent).toBe('sales');
    expect(metric?.confidence).toBe(0.9);
    expect(metric?.inputTokens).toBeGreaterThan(0);
  });

  it('Phase-42 prefetched preamble answer: passed through, zero-token router-preamble metric', async () => {
    const answer = { choice: 'sales', confidence: 0.91, probabilities: { sales: 0.91 } };
    mocks.jevRoute.mockResolvedValue({
      jevUsed: true, intent: 'sales', confidence: 0.91, cached: false, dropped: 0,
      usage: { inputTokens: 999, outputTokens: 0, costUsd: 0.04, reported: true },
      tools: [{ name: 'a.tool' }],
    });
    const consumePreambleRoute = vi.fn(() => answer);
    const out = await routeCycleTools(fakeDeps({ consumePreambleRoute }));
    expect(names(out)).toEqual(['b.tool', 'a.tool']);
    expect(consumePreambleRoute).toHaveBeenCalledOnce();
    expect(mocks.jevRoute).toHaveBeenCalledWith('co1', expect.anything(), expect.any(Set), answer);
    // The preamble already charged the call once — routing must not bill again.
    const metric = getJevMetrics().find((m) => m.label === 'router-preamble');
    expect(metric?.inputTokens).toBe(0);
    expect(metric?.costUsd).toBe(0);
    expect(metric?.confidence).toBe(0.91);
    expect(getJevMetrics().some((m) => m.label === 'router')).toBe(false);
  });

  it('JEV cached hit: zero tokens, zero cost recorded', async () => {
    mocks.jevRoute.mockResolvedValue({
      jevUsed: true, intent: 'sales', confidence: 0.9, cached: true, dropped: 0,
      tools: [{ name: 'a.tool' }],
    });
    await routeCycleTools(fakeDeps());
    const metric = getJevMetrics().find((m) => m.label === 'router-cached');
    expect(metric?.inputTokens).toBe(0);
    expect(metric?.costUsd).toBe(0);
  });

  it('JEV declines (jevUsed false): keyword fallback serves, fallback metric only', async () => {
    mocks.jevRoute.mockResolvedValue({
      jevUsed: false, intent: 'fallback', confidence: 0, dropped: 0,
      tools: [{ name: 'a.tool' }],
    });
    const out = await routeCycleTools(fakeDeps());
    expect(names(out)).toEqual(['b.tool']);
    expect(getJevMetrics().map((m) => m.label)).toEqual(['router-fallback']);
    expect(getJevMetrics()[0].jevUsed).toBe(false);
  });

  it('JEV throws: caught, keyword fallback serves', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.jevRoute.mockRejectedValue(new Error('jev down'));
    const out = await routeCycleTools(fakeDeps());
    expect(names(out)).toEqual(['b.tool']);
    expect(getJevMetrics().map((m) => m.label)).toEqual(['router-fallback']);
  });

  it('planned tool advertised-set union reaches the JEV router; guarantee replaces last', async () => {
    mocks.jevRoute.mockResolvedValue({
      jevUsed: true, intent: 'sales', confidence: 0.9, cached: false, dropped: 0,
      tools: [{ name: 'a.tool' }, { name: 'b.tool' }],
    });
    const deps = fakeDeps({
      getPlannedWriteTool: () => 'sales.create_invoice',
      extraAdvertisedTools: () => new Set(['x.tool']),
    });
    const out = await routeCycleTools(deps);
    const advertisedArg = mocks.jevRoute.mock.calls[0][2] as Set<string>;
    expect(advertisedArg.has('x.tool')).toBe(true);
    expect(advertisedArg.has('sales.create_invoice')).toBe(true);
    // Missing planned literal replaces the LAST advertised tool in merged list.
    expect(names(out)).toEqual(['b.tool', 'sales.create_invoice']);
  });

  it('planned tool already advertised: list untouched', async () => {
    mocks.jevRoute.mockResolvedValue({
      jevUsed: true, intent: 'sales', confidence: 0.9, cached: false, dropped: 0,
      tools: [{ name: 'sales.create_invoice' }, { name: 'a.tool' }],
    });
    const out = await routeCycleTools(fakeDeps({ getPlannedWriteTool: () => 'sales.create_invoice' }));
    expect(names(out)).toEqual(['b.tool', 'sales.create_invoice', 'a.tool']);
  });

  it('planned tool not visible to the user: guarantee is a no-op', async () => {
    mocks.getVisibleTools.mockReturnValue([{ name: 'a.tool' }]);
    mocks.kwRoute.mockReturnValue({ tools: [{ name: 'a.tool' }], dropped: 0, routedByIntent: false });
    const out = await routeCycleTools(fakeDeps({ getPlannedWriteTool: () => 'sales.create_invoice' }));
    expect(names(out)).toEqual(['a.tool']);
  });

  it('empty routed list + visible planned tool: planned literal is the only advertisement', async () => {
    mocks.jevRoute.mockResolvedValue({
      jevUsed: true, intent: 'sales', confidence: 0.9, cached: false, dropped: 0,
      tools: [],
    });
    const out = await routeCycleTools(fakeDeps({ getPlannedWriteTool: () => 'sales.create_invoice' }));
    expect(names(out)).toEqual(['sales.create_invoice']);
  });

  it('ensurePlannedToolAdvertised: null/already-present returns the same array', () => {
    const list = [{ function: { name: 'a.tool' } }] as never[];
    expect(ensurePlannedToolAdvertised(list, null)).toBe(list);
    const present = [{ function: { name: 'sales.create_invoice' } }] as never[];
    expect(ensurePlannedToolAdvertised(present, 'sales.create_invoice')).toBe(present);
  });
});
