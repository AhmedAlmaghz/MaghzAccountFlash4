import { describe, it, expect } from 'vitest';
import {
  buildSpecFromAssistantText,
  buildSpecFromChatReport,
  extractMarkdownTables,
  hasReportTable,
} from './reportExport';
import type { ChatReportData } from '../types';

const SAMPLE: ChatReportData = {
  title: 'أفضل العملاء',
  columns: [
    { key: 'customer_name', label: 'العميل', format: 'text' },
    { key: 'total_amount', label: 'المبلغ', format: 'money' },
  ],
  rows: [
    { customer_name: 'أحمد', total_amount: 5000 },
    { customer_name: 'خالد', total_amount: 3000 },
  ],
  summary: ['إجمالي المبيعات: 250,000'],
  totals: { label: 'الإجمالي', values: { total_amount: 8000 } },
  chart: {
    type: 'bar',
    title: 'أفضل العملاء',
    categoryKey: 'customer_name',
    categoryLabel: 'العميل',
    series: [{ key: 'total_amount', label: 'المبلغ' }],
  },
};

describe('buildSpecFromChatReport', () => {
  it('maps columns/rows/totals/summary into a universal ReportSpec', () => {
    const spec = buildSpecFromChatReport(SAMPLE);
    expect(spec.meta.title).toBe('أفضل العملاء');
    expect(spec.meta.direction).toBe('rtl');
    expect(spec.columns.map((c) => c.header)).toEqual(['العميل', 'المبلغ']);
    expect(spec.rows).toHaveLength(2);
    expect(spec.totals?.values.total_amount).toBe(8000);
    expect(spec.summaryLines).toEqual(['إجمالي المبيعات: 250,000']);
    expect(spec.filename).toMatch(/^chat-report-/);
    expect(spec.images).toBeUndefined();
  });

  it('embeds the chart snapshot image when provided', () => {
    const spec = buildSpecFromChatReport(SAMPLE, { chartPngDataUrl: 'data:image/png;base64,AAA' });
    expect(spec.images).toHaveLength(1);
    expect(spec.images![0].dataUrl).toBe('data:image/png;base64,AAA');
    expect(spec.images![0].caption).toBe('أفضل العملاء');
  });
});

describe('assistant-text report specs', () => {
  const TEXT = [
    '📊 **تقرير مبيعات مارس**',
    '- إجمالي المبيعات: 250,000',
    '- أفضل عميل: أحمد',
    '',
    '| العميل | المبلغ |',
    '|---|---|',
    '| أحمد | 5,000 |',
    '| خالد | 3,000 |',
  ].join('\n');

  it('detects tables and builds a spec scoped to this single reply', () => {
    expect(hasReportTable(TEXT)).toBe(true);
    expect(hasReportTable('رد عادي بلا جداول')).toBe(false);
    const spec = buildSpecFromAssistantText(TEXT);
    expect(spec).not.toBeNull();
    expect(spec!.columns.map((c) => c.header)).toEqual(['العميل', 'المبلغ']);
    expect(spec!.rows).toHaveLength(2);
    expect(spec!.meta.title).toContain('تقرير مبيعات مارس');
    expect(spec!.summaryLines?.length).toBeGreaterThanOrEqual(1);
  });

  it('returns null without a table and picks the largest table', () => {
    expect(buildSpecFromAssistantText('نص فقط')).toBeNull();
    const multi = [
      '| أ | ب |', '|---|---|', '| 1 | 2 |', '',
      '| ج | د |', '|---|---|', '| 1 | 2 |', '| 3 | 4 |', '| 5 | 6 |',
    ].join('\n');
    const tables = extractMarkdownTables(multi);
    expect(tables).toHaveLength(2);
    const spec = buildSpecFromAssistantText(multi);
    expect(spec!.rows).toHaveLength(3);
  });
});
