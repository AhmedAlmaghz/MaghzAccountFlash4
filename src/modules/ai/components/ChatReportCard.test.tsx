import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('./ChatChart', () => ({
  ChatChart: () => <div data-testid="mock-chart" />,
}));

const printReportHtml = vi.fn();
const exportReportPdf = vi.fn().mockResolvedValue(undefined);
const exportReportExcel = vi.fn().mockResolvedValue(undefined);
vi.mock('@/core/reports', () => ({
  getReportBranding: () => ({ companyName: 'شركتي', currency: 'YER' }),
  printReportHtml,
  exportReportPdf,
  exportReportExcel,
}));

import { ChatReportCard } from './ChatReportCard';
import { useAppStore } from '@/core/store';
import type { ChatReportData } from '../types';

const DATA: ChatReportData = {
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

describe('ChatReportCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({ language: 'ar' });
  });

  it('renders title, KPI summary, table rows and totals', () => {
    render(<ChatReportCard data={DATA} />);
    expect(screen.getAllByText('أفضل العملاء').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/إجمالي المبيعات/)).toBeInTheDocument();
    expect(screen.getByText('أحمد')).toBeInTheDocument();
    expect(screen.getByText('الإجمالي')).toBeInTheDocument();
  });

  it('print button builds a spec from THIS reply and calls the universal printer', async () => {
    render(<ChatReportCard data={DATA} />);
    fireEvent.click(screen.getByRole('button', { name: /طباعة هذا الرد/ }));
    await waitFor(() => expect(printReportHtml).toHaveBeenCalledTimes(1));
    const spec = printReportHtml.mock.calls[0][0];
    expect(spec.meta.title).toBe('أفضل العملاء');
    expect(spec.rows).toHaveLength(2);
    expect(spec.branding.companyName).toBe('شركتي');
  });

  it('PDF button routes to the universal PDF exporter', async () => {
    render(<ChatReportCard data={DATA} />);
    fireEvent.click(screen.getByRole('button', { name: /تصدير PDF/ }));
    await waitFor(() => expect(exportReportPdf).toHaveBeenCalledTimes(1));
  });
});
