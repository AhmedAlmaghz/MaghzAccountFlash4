import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const printReportHtml = vi.fn();
vi.mock('@/core/reports', () => ({
  getReportBranding: () => ({ companyName: 'شركتي', currency: 'YER' }),
  printReportHtml,
  exportReportPdf: vi.fn().mockResolvedValue(undefined),
  exportReportExcel: vi.fn().mockResolvedValue(undefined),
}));
import { MessageBubble } from './MessageBubble';
import { useAppStore } from '@/core/store';
import type { ChatMessage, PendingToolCall } from '../types';
import type { Suggestion } from '../suggestions/suggestionEngine';

function makeMessage(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    kind: 'text',
    content: 'تم إنجاز العملية',
    createdAt: 0,
    ...partial,
  };
}

function makeSuggestion(id: string, type: Suggestion['type']): Suggestion {
  return {
    id,
    type,
    labelKey: 'ai.suggestions.invoice',
    ...(type === 'navigate' ? { path: '/sales/invoices' } : { promptKey: 'ai.actions.createAnother' }),
  };
}

describe('MessageBubble suggestion chips', () => {
  beforeEach(() => {
    useAppStore.setState({ language: 'ar' });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  it('renders suggestion chips for the assistant message', () => {
    const suggestions = [makeSuggestion('nav-1', 'navigate'), makeSuggestion('prompt-1', 'prompt')];
    render(<MessageBubble message={makeMessage({})} suggestions={suggestions} />);
    // labelKey ai.suggestions.invoice = "أنشئ فاتورة مبيعات جديدة"
    expect(screen.getAllByText('أنشئ فاتورة مبيعات جديدة')).toHaveLength(2);
  });

  it('calls onSuggestion with the clicked suggestion', () => {
    const onSuggestion = vi.fn();
    const suggestions = [makeSuggestion('nav-1', 'navigate')];
    render(
      <MessageBubble
        message={makeMessage({})}
        suggestions={suggestions}
        onSuggestion={onSuggestion}
      />
    );
    fireEvent.click(screen.getAllByRole('button', { name: /أنشئ فاتورة مبيعات جديدة/ })[0]);
    expect(onSuggestion).toHaveBeenCalledWith(suggestions[0]);
  });

  it('does not render chips for user messages', () => {
    const suggestions = [makeSuggestion('nav-1', 'navigate')];
    render(<MessageBubble message={makeMessage({ role: 'user', content: 'مرحبا' })} suggestions={suggestions} />);
    expect(screen.queryByRole('button', { name: /أنشئ فاتورة مبيعات جديدة/ })).not.toBeInTheDocument();
  });

  it('renders tool call card for a tool message', () => {
    const toolCall: PendingToolCall = {
      callId: 'c1',
      toolName: 'sales.create_invoice',
      label: 'sales.create_invoice',
      args: {},
      status: 'success',
      dangerLevel: 'read',
    };
    // Read steps fold away by default (final-result-only); with steps on they render.
    render(<MessageBubble message={makeMessage({ toolCall, content: '' })} showSteps />);
    expect(screen.getByText('sales.create_invoice')).toBeInTheDocument();
  });

  it('does not render chips when the array is empty', () => {
    render(<MessageBubble message={makeMessage({})} suggestions={[]} />);
    expect(screen.queryByRole('button', { name: /أنشئ فاتورة مبيعات جديدة/ })).not.toBeInTheDocument();
  });

  // Phase-1: while streaming, render plain pre-wrap text (no per-chunk
  // markdown parse); the completed bubble promotes to RichText.
  it('renders literal markdown while streaming and rich text when done', () => {
    const content = '**مهم**\n| أ | ب |\n|---|---|\n| 1 | 2 |';
    const { rerender } = render(
      <MessageBubble message={makeMessage({ content })} streaming />,
    );
    expect(screen.getByText(/مهم/)).toBeInTheDocument();
    expect(document.querySelector('strong')).toBeNull();
    expect(document.querySelector('table')).toBeNull();

    rerender(<MessageBubble message={makeMessage({ content })} streaming={false} />);
    expect(document.querySelector('strong')).not.toBeNull();
    expect(document.querySelector('table')).not.toBeNull();
  });

  it('shows per-reply print/PDF actions only on assistant replies carrying a table', async () => {
    const tableContent = '**تقرير المبيعات**\n| العميل | المبلغ |\n|---|---|\n| أحمد | 5,000 |\n| خالد | 3,000 |';
    render(<MessageBubble message={makeMessage({ content: tableContent })} />);
    const printBtn = screen.getByRole('button', { name: /طباعة هذا الرد/ });
    expect(screen.getByRole('button', { name: /تصدير PDF/ })).toBeInTheDocument();

    fireEvent.click(printBtn);
    await waitFor(() => expect(printReportHtml).toHaveBeenCalledTimes(1));
    const spec = printReportHtml.mock.calls[0][0];
    // Scoped to THIS reply's table only — never the whole session.
    expect(spec.rows).toHaveLength(2);
  });

  // 2026-12-26 directive: internal search/resolution steps render nothing.
  it('renders nothing for silent search/resolution tool calls', () => {
    const silent: PendingToolCall = {
      callId: 's1',
      toolName: 'ai.resolve_entities',
      label: 'حل الكيانات',
      args: {},
      status: 'success',
      dangerLevel: 'read',
      resultSummary: 'تم حل عميل واحد',
    };
    const { container } = render(
      <MessageBubble message={makeMessage({ kind: 'tool', content: '', toolCall: silent })} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('still shows silent tool cards when they error', () => {
    const silentError: PendingToolCall = {
      callId: 's2',
      toolName: 'jev.search_all',
      label: 'بحث موحد',
      args: {},
      status: 'error',
      dangerLevel: 'read',
      resultSummary: 'فشل البحث الموحد',
    };
    render(
      <MessageBubble message={makeMessage({ kind: 'tool', content: '', toolCall: silentError })} />,
    );
    expect(screen.getByText(/فشل البحث الموحد/)).toBeInTheDocument();
  });

  // 2027-01-01 directive: analytics executions are hidden thinking steps —
  // no card, no report, no error bubble; only the final text is visible.
  it('renders nothing for analytics tool calls (success with report, error, compare)', () => {
    const withReport: PendingToolCall = {
      callId: 'a1',
      toolName: 'analytics.query',
      label: 'استعلام تحليلي عام',
      args: { view: 'v_monthly_sales_by_product' },
      status: 'success',
      dangerLevel: 'read',
      resultSummary: 'count: 6',
      report: {
        title: 'مبيعات شهرية',
        columns: [{ key: 'qty_base', label: 'الكمية', format: 'money' }],
        rows: [{ qty_base: 627 }],
      },
    };
    const { container } = render(
      <MessageBubble message={makeMessage({ kind: 'tool', content: '', toolCall: withReport })} />,
    );
    expect(container.firstChild).toBeNull();

    const errored: PendingToolCall = {
      ...withReport,
      callId: 'a2',
      toolName: 'analytics.compare',
      status: 'error',
      report: undefined,
      resultSummary: 'منظر غير معروف',
    };
    const { container: c2 } = render(
      <MessageBubble message={makeMessage({ kind: 'tool', content: '', toolCall: errored })} />,
    );
    expect(c2.firstChild).toBeNull();
  });

  it('never hides a hypothetical analytics WRITE (confirmation surface stays visible)', () => {
    const futureWrite: PendingToolCall = {
      callId: 'a3',
      toolName: 'analytics.future_write',
      label: 'عملية تحليلية كاتبة',
      args: {},
      status: 'success',
      dangerLevel: 'write',
      resultSummary: 'نتيجة ظاهرة مقصوداً',
    };
    render(<MessageBubble message={makeMessage({ kind: 'tool', content: '', toolCall: futureWrite })} />);
    expect(screen.getByText(/نتيجة ظاهرة مقصوداً/)).toBeInTheDocument();
  });

  // 2026-12-27 directive: final result only by default; steps on demand.
  const READ_REPORT_CALL: PendingToolCall = {
    callId: 'r1',
    toolName: 'sales.invoices_detailed',
    label: 'فواتير المبيعات التفصيلية',
    args: {},
    status: 'success',
    dangerLevel: 'read',
    resultSummary: 'خطوة بحث وسيطة',
    report: {
      title: 'فواتير المبيعات التفصيلية',
      columns: [{ key: 'amount', label: 'المبلغ', format: 'money' }],
      rows: [{ amount: 42 }],
    },
  };

  it('hides intermediate narration bubbles by default, shows them with steps on', () => {
    const narration = makeMessage({ content: 'سأبحث عن فواتيرك الآن…' });
    const hidden = render(<MessageBubble message={narration} intermediate />);
    expect(hidden.container.firstChild).toBeNull();
    hidden.unmount();
    render(<MessageBubble message={narration} intermediate showSteps />);
    // With steps on, ChatPanel passes intermediate=false; the bubble renders.
    expect(screen.getByText(/سأبحث عن فواتيرك/)).toBeInTheDocument();
  });

  it('final report: tool card folded, report card visible (final-result-only mode)', () => {
    render(
      <MessageBubble
        message={makeMessage({ kind: 'tool', content: '', toolCall: READ_REPORT_CALL })}
        hideReportCard={false}
      />,
    );
    // Tool-step chrome folded away…
    expect(screen.queryByText(/خطوة بحث وسيطة/)).not.toBeInTheDocument();
    // …but the deliverable report (with print actions) is right there.
    expect(screen.getByRole('button', { name: /طباعة هذا الرد/ })).toBeInTheDocument();
  });

  it('intermediate report fetches render nothing by default', () => {
    const { container } = render(
      <MessageBubble
        message={makeMessage({ kind: 'tool', content: '', toolCall: READ_REPORT_CALL })}
        hideReportCard
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('shows read step cards (folded) when steps are on', () => {
    render(
      <MessageBubble
        message={makeMessage({ kind: 'tool', content: '', toolCall: READ_REPORT_CALL })}
        showSteps
        hideReportCard
      />,
    );
    expect(screen.getByText('فواتير المبيعات التفصيلية')).toBeInTheDocument();
  });

  it('hides report actions on plain replies and user messages', () => {
    const { rerender } = render(<MessageBubble message={makeMessage({ content: 'رد عادي' })} />);
    expect(screen.queryByRole('button', { name: /طباعة هذا الرد/ })).not.toBeInTheDocument();
    rerender(
      <MessageBubble
        message={makeMessage({ role: 'user', content: '| أ | ب |\n|---|---|\n| 1 | 2 |' })}
      />,
    );
    expect(screen.queryByRole('button', { name: /طباعة هذا الرد/ })).not.toBeInTheDocument();
  });
});
