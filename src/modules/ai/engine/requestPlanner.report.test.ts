import { describe, it, expect } from 'vitest';
import { planRequest, renderPlannedSlots, extractReportPeriod, detectReportRead } from './requestPlanner';
import { normalizeArabic } from '@/core/utils/normalizeArabic';

const NOW = new Date(2026, 11, 15); // 2026-12-15

describe('report-read planning', () => {
  it('turns a bare KPI question into a report-read with current-month default (no ask)', () => {
    const p = planRequest('كم إجمالي مبيعاتنا؟');
    expect(p.plan).toBe('report-read');
    expect(p.missing).toHaveLength(0);
    expect(p.writeTool).toBeNull();
    expect(p.report?.period.assumed).toBe(true);
    expect(p.report?.period.labelAr).toBe('الشهر الحالي');
    const hint = renderPlannedSlots(p);
    expect(hint).toContain('do NOT ask clarifying questions');
    expect(hint).toContain(p.report!.period.fromDate);
  });

  it('honors explicit periods instead of the default', () => {
    expect(extractReportPeriod(normalizeArabic('مبيعات الشهر الماضي'), 'مبيعات الشهر الماضي', NOW).labelAr).toBe('الشهر الماضي');
    expect(extractReportPeriod(normalizeArabic('تقرير اليوم'), 'تقرير اليوم', NOW)).toMatchObject({
      fromDate: '2026-12-15', toDate: '2026-12-15',
    });
    const range = extractReportPeriod(
      normalizeArabic('من 2026-01-01 إلى 2026-03-31'),
      'من 2026-01-01 إلى 2026-03-31',
      NOW,
    );
    expect(range).toMatchObject({ fromDate: '2026-01-01', toDate: '2026-03-31', assumed: false });
  });

  it('captures comparison, chart, export and grouping flags deterministically', () => {
    const p = planRequest('قارن مبيعات هذا الشهر بالشهر الماضي حسب العميل وارسمها بيانياً واطبع التقرير');
    expect(p.plan).toBe('report-read');
    expect(p.report?.compareWithPrevious).toBe(true);
    expect(p.report?.chartRequested).toBe(true);
    expect(p.report?.exportRequested).toBe('print');
    expect(p.report?.groupByHint).toBe('عميل');
    const hint = renderPlannedSlots(p)!;
    expect(hint).toContain('analytics.compare');
    expect(hint).toContain('report card');
  });

  it('never hijacks write commands into report reads', () => {
    const writes = [
      'سجل فاتورة مبيعات للعميل أحمد: كنافة 20 بسعر 500',
      'أنشئ سند قبض من العميل أحمد بمبلغ 5000',
      'رحّل فواتير اليوم',
      'ادفع للمورد أبو العز 30000',
    ];
    for (const w of writes) {
      expect(planRequest(w).plan, w).not.toBe('report-read');
    }
  });

  it('keeps generic chat generic and detector pure for non-reports', () => {
    expect(planRequest('مرحبا كيف حالك؟').plan).toBe('generic');
    expect(detectReportRead(normalizeArabic('ما هو الطقس غداً'), 'ما هو الطقس غداً', NOW)).toBeNull();
  });

  it('treats analysis questions (لماذا انخفض الربح) as report reads with explicit current-month period', () => {
    const p = planRequest('لماذا انخفض الربح هذا الشهر؟');
    expect(p.plan).toBe('report-read');
    expect(p.report?.period.labelAr).toBe('الشهر الحالي');
    expect(p.report?.period.assumed).toBe(false);
  });

  it('keeps the current month as primary period in comparison sentences', () => {
    const r = detectReportRead(
      normalizeArabic('قارن مبيعات هذا الشهر بالشهر الماضي'),
      'قارن مبيعات هذا الشهر بالشهر الماضي',
      NOW,
    );
    expect(r?.period.labelAr).toBe('الشهر الحالي');
    expect(r?.compareWithPrevious).toBe(true);
  });
});
