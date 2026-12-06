import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * JEV promotion measurement (Phase-4) — SKIPPED unless TYPESAFE_API_KEY is
 * present in the environment (keyed CI / local keyed run only).
 *
 * Scores the SAME golden router phrases through (a) the legacy keyword
 * router and (b) the JEV Choice router, and asserts JEV ≥ legacy. This is
 * the promotion criterion recorded in AI_OVERVIEW: JEV stays advisory-only
 * until a keyed run shows it beats the deterministic router on real
 * phrases. A failure here is a REAL measurement, not a code regression —
 * read the printed accuracies before touching thresholds.
 */
const hasKey = !!process.env.TYPESAFE_API_KEY;

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({
    isElectronPg: vi.fn(() => false),
    query: vi.fn(async () => ({ success: true, rows: [] })),
  })),
  isElectronPg: vi.fn(() => false),
}));

vi.mock('../jev/jevConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jev/jevConfig')>();
  return {
    ...actual,
    getJevConfig: vi.fn(async () => ({
      enabled: true,
      apiKey: process.env.TYPESAFE_API_KEY ?? null,
      routerEnabled: true,
      guardEnabled: true,
      model: 'jev-latest',
      baseUrl: 'https://api.typesafe.ai',
    })),
  };
});

import { routeToolsForCycle } from '../engine/toolRouter';
import { jevRouteToolsForCycle, clearRouterCache } from '../jev/jevToolRouter';
import { ensureToolsRegistered } from '../tools';
import { clearToolRegistry } from '../tools/registry';
import { ROUTER_CASES } from './goldenData';
import { useAuthStore } from '@/modules/auth/store';
import type { User } from '@/modules/auth/types';
import type { LlmMessage } from '../types';

const adminUser: User = { id: '1', username: 'admin', email: 'a@b.com', role: 'super_admin', isActive: true };
const COMPANY = 'golden-company';

function score(names: string[], expectTool?: string, expectPrefix?: string): boolean {
  return expectTool ? names.includes(expectTool) : names.some((n) => n.startsWith(expectPrefix ?? ''));
}

describe.skipIf(!hasKey)('JEV router vs legacy keyword router (keyed measurement)', () => {
  beforeEach(() => {
    clearToolRegistry();
    useAuthStore.getState().logout();
    useAuthStore.getState().login(adminUser);
    ensureToolsRegistered();
    clearRouterCache();
  });

  it('JEV routing accuracy on golden phrases is at least the legacy router', async () => {
    let legacyHits = 0;
    let jevHits = 0;
    let jevConsulted = 0;
    for (const c of ROUTER_CASES) {
      const messages = [{ role: 'user', content: c.text } as LlmMessage];
      const legacy = routeToolsForCycle(messages).tools.map((t) => t.name);
      if (score(legacy, c.expectTool, c.expectPrefix)) legacyHits++;
      const jev = await jevRouteToolsForCycle(COMPANY, messages);
      if (jev.jevUsed) jevConsulted++;
      const jevNames = jev.tools.map((t) => t.name);
      if (score(jevNames, c.expectTool, c.expectPrefix)) jevHits++;
    }
    console.log(
      `[jev-compare] legacy=${legacyHits}/${ROUTER_CASES.length} jev=${jevHits}/${ROUTER_CASES.length} jevConsulted=${jevConsulted}/${ROUTER_CASES.length}`,
    );
    expect(jevConsulted).toBeGreaterThan(0);
    expect(jevHits).toBeGreaterThanOrEqual(legacyHits);
  }, 180000);
});
