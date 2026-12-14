import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Golden gate (Phase-3): the deterministic layers must not regress.
 * Planner/entity/claims are pure — 100% required. Router runs against the
 * REAL registry (all 297 tools, super_admin visibility) through the legacy
 * keyword router; ≥90% required with every miss named in the failure list
 * (a miss = the model would waste a turn rediscovering via find_tools).
 */
vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({
    isElectronPg: vi.fn(() => false),
    query: vi.fn(async () => ({ success: true, rows: [] })),
  })),
  isElectronPg: vi.fn(() => false),
}));

import { runGoldenEval } from './goldenEval';
import { routeToolsForCycle } from '../engine/toolRouter';
import { ensureToolsRegistered } from '../tools';
import { clearToolRegistry } from '../tools/registry';
import { useAuthStore } from '@/modules/auth/store';
import type { User } from '@/modules/auth/types';
import type { LlmMessage } from '../types';

const adminUser: User = { id: '1', username: 'admin', email: 'a@b.com', role: 'super_admin', isActive: true };

describe('golden eval gate (deterministic agent layers)', () => {
  beforeEach(() => {
    clearToolRegistry();
    useAuthStore.getState().logout();
    useAuthStore.getState().login(adminUser);
    ensureToolsRegistered();
  });

  const report = () =>
    runGoldenEval((phrase: string) =>
      routeToolsForCycle([{ role: 'user', content: phrase } as LlmMessage]).tools.map((t) => t.name),
    );

  function expectCategoryPerfect(r: ReturnType<typeof report>, category: string) {
    const slot = r.byCategory[category];
    if (!slot || slot.passed !== slot.total) {
      throw new Error(
        `${category} golden failures (${slot?.passed}/${slot?.total}):\n${JSON.stringify(r.failures.filter((f) => f.category === category), null, 2)}`,
      );
    }
    expect(slot.passed).toBe(slot.total);
  }

  it('planner cases: 100% intent/writeTool/slots accuracy', () => {
    expectCategoryPerfect(report(), 'planner');
  });

  it('entity decision cases: 100% threshold accuracy', () => {
    expectCategoryPerfect(report(), 'entity');
  });

  it('claims guard cases: 100% accuracy', () => {
    expectCategoryPerfect(report(), 'claims');
  });

  it('router cases: ≥90% of phrases advertise the needed tool (misses named)', () => {
    const r = report();
    const router = r.byCategory.router;
    expect(router).toBeDefined();
    const misses = r.failures.filter((f) => f.category === 'router');
    expect(router.passed / router.total, `router misses: ${JSON.stringify(misses, null, 2)}`).toBeGreaterThanOrEqual(0.9);
  });

  it('aggregate report is well-formed', () => {
    const r = report();
    expect(r.total).toBeGreaterThan(40);
    expect(r.accuracy).toBeGreaterThanOrEqual(0.9);
    expect(r.byCategory.planner.total).toBeGreaterThan(0);
    expect(r.byCategory.router.total).toBeGreaterThan(0);
  });
});
