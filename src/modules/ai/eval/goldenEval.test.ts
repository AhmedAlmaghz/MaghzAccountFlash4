import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Golden gate (Phase-3): the deterministic layers must not regress.
 * Planner/entity/claims are pure — 100% required. Router runs against the
 * REAL registry (all 295 tools, super_admin visibility) through the legacy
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
import { clearToolRegistry, getAllTools } from '../tools/registry';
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

  // Phase-0: analytics.* shipped unreachable (no domain group). The golden
  // set now carries four analytics cases, but a NEW tool family must never
  // again be the thing that discovers its own routing gap at runtime. This
  // gate walks every registered domain prefix and demands it be reachable
  // through either ALWAYS_ON or a keyword route on a representative phrase.
  it('every tool domain prefix is routable (no unreachable family)', () => {
    const prefixes = [...new Set(getAllTools().map((t) => t.name.split('.')[0]))].sort();
    // One Arabic probe per domain — a phrase a real user would write. A
    // prefix with no working probe can only ever be reached by accident
    // through app.find_tools, which is exactly the analytics.* defect.
    const probes: Record<string, string> = {
      accounting: 'أعطني تقرير الميزان والقيود',
      ai: 'ما حالة الدفعة الحالية؟',
      analytics: 'افتح مستكشف التحليلات وشغل استعلاماً محفوظاً',
      app: 'اذهب إلى صفحة العملاء',
      core: 'ما هي بيانات الشركة؟',
      crm: 'أعطني تقرير العملاء المحتملين',
      diagnose: 'لماذا فشل ترحيل الفاتورة؟',
      hr: 'أعطني كشف الرواتب والحضور',
      inventory: 'ما المخزون الحالي؟',
      jev: 'ابحث عن العميل محمد',
      manufacturing: 'أعطني تقرير أوامر التشغيل',
      pos: 'أعطني تقرير ورديات الكاشير',
      purchases: 'أعطني فواتير المشتريات',
      read: 'أعطني حضور اليوم',
      reports: 'أعطني لوحة المؤشرات',
      sales: 'أعطني فواتير المبيعات',
      search: 'ابحث عن عميل باسم محمد',
      settings: 'أعطني الصناديق والفروع',
      tax: 'ما هي الضريبة هذا الشهر؟',
    };
    const missingProbe = prefixes.filter((p) => !probes[p]);
    expect(missingProbe, `add an Arabic probe for: ${missingProbe.join(', ')}`).toEqual([]);
    const unreachable: string[] = [];
    for (const prefix of prefixes) {
      const names = routeToolsForCycle([{ role: 'user', content: probes[prefix] } as LlmMessage]).tools.map((t) => t.name);
      if (!names.some((n) => n.startsWith(`${prefix}.`))) unreachable.push(prefix);
    }
    expect(unreachable, `unroutable tool families: ${unreachable.join(', ')}`).toEqual([]);
  });

  it('aggregate report is well-formed', () => {
    const r = report();
    expect(r.total).toBeGreaterThan(40);
    expect(r.accuracy).toBeGreaterThanOrEqual(0.9);
    expect(r.byCategory.planner.total).toBeGreaterThan(0);
    expect(r.byCategory.router.total).toBeGreaterThan(0);
  });
});
