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
    render(<MessageBubble message={makeMessage({ toolCall, content: '' })} />);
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
