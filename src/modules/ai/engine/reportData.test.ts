import { describe, it, expect } from 'vitest';
import { deriveReportData } from './reportData';

describe('deriveReportData', () => {
  it('derives a bar chart + totals from a categorical result array', () => {
    const data = deriveReportData('sales.top_customers', [
      { customer_name: 'أحمد', total_amount: 5000, invoice_count: 3 },
      { customer_name: 'خالد', total_amount: 3000, invoice_count: 2 },
      { customer_name: 'سامي', total_amount: 1000, invoice_count: 1 },
    ]);
    expect(data).not.toBeNull();
    expect(data!.title).toBe('أفضل العملاء');
    expect(data!.columns.map((c) => c.key)).toContain('customer_name');
    expect(data!.columns.find((c) => c.key === 'customer_name')?.label).toBe('العميل');
    expect(data!.chart?.type).toBe('bar');
    expect(data!.chart?.categoryKey).toBe('customer_name');
    expect(data!.totals?.values.total_amount).toBe(9000);
    expect(data!.rows).toHaveLength(3);
  });

  it('derives an area chart for a single-series temporal result', () => {
    const data = deriveReportData('analytics.query', {
      rows: [
        { month: '2026-01', total_sales: 100 },
        { month: '2026-02', total_sales: 150 },
        { month: '2026-03', total_sales: 120 },
        { month: '2026-04', total_sales: 200 },
      ],
      count: 4,
    });
    expect(data?.chart?.type).toBe('area');
    expect(data?.chart?.categoryKey).toBe('month');
  });

  it('derives a pie for a small share result', () => {
    const data = deriveReportData('sales.cash_vs_credit', [
      { type: 'نقدي', percent: 60 },
      { type: 'آجل', percent: 40 },
    ]);
    expect(data?.chart?.type).toBe('pie');
  });

  it('surfaces scalar stats as summary lines and rows from the same payload', () => {
    const data = deriveReportData('sales.revenue_analysis', {
      totalSales: 250000,
      invoiceCount: 120,
      byProduct: [
        { product_name: 'كنافة', total_amount: 80000 },
        { product_name: 'بسبوسة', total_amount: 40000 },
      ],
    });
    expect(data).not.toBeNull();
    expect(data!.summary?.join('\n')).toContain('إجمالي المبيعات');
    expect(data!.rows).toHaveLength(2);
    expect(data!.rows[0].product_name).toBe('كنافة');
  });

  it('returns null for non-tabular results (writes, scalars, errors, empty)', () => {
    expect(deriveReportData('sales.create_invoice', { id: 'x', success: true })).toBeNull();
    expect(deriveReportData('sales.create_invoice', 42)).toBeNull();
    expect(deriveReportData('analytics.query', { error: 'منظر غير معروف' })).toBeNull();
    expect(deriveReportData('analytics.query', { rows: [] })).toBeNull();
    expect(deriveReportData('sales.get_invoices', null)).toBeNull();
  });

  it('caps persisted rows at 200 and flags truncation with the full total', () => {
    const rows = Array.from({ length: 260 }, (_, i) => ({
      product_name: `صنف ${i}`,
      total_amount: i,
    }));
    const data = deriveReportData('sales.sales_by_product', rows);
    expect(data!.rows).toHaveLength(200);
    expect(data!.truncated).toBe(true);
    expect(data!.totalAvailable).toBe(260);
  });

  it('never carries internal/noisy fields into the persisted payload', () => {
    const data = deriveReportData('analytics.compare', {
      rows: [
        { customer_name: 'أحمد', total_amount_a: 100, total_amount_b: 80, _internal: 'x' },
        { customer_name: 'خالد', total_amount_a: 50, total_amount_b: 60, _internal: 'y' },
      ],
    });
    const keys = data!.columns.map((c) => c.key);
    expect(keys).not.toContain('_internal');
    expect(keys).not.toContain('id');
    expect(JSON.stringify(data!.rows)).not.toContain('_internal');
  });

  it('uses the first section rows for multi_query payloads', () => {
    const data = deriveReportData('analytics.multi_query', {
      sections: [
        { label: 'المبيعات', rows: [{ month: '2026-01', total: 10 }, { month: '2026-02', total: 20 }] },
        { label: 'الذمم', rows: [{ customer_name: 'أحمد', balance: 5 }] },
      ],
      count: 2,
    });
    expect(data).not.toBeNull();
    expect(data!.rows[0]).toMatchObject({ month: '2026-01' });
  });
});
