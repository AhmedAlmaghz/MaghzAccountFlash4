import { describe, it, expect } from 'vitest';
import { computeStepVisibility } from './stepVisibility';
import type { ChatMessage } from '../types';

function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role'>): ChatMessage {
  return { kind: 'text', content: '', createdAt: 0, ...partial } as ChatMessage;
}

const tool = (id: string, withReport = false): ChatMessage =>
  msg({
    id,
    role: 'assistant',
    kind: 'tool',
    content: '',
    toolCall: {
      callId: id,
      toolName: 'sales.invoices_detailed',
      label: 'فواتير',
      args: {},
      status: 'success',
      dangerLevel: 'read',
      ...(withReport
        ? {
            report: {
              title: 'تقرير',
              columns: [{ key: 'amount', label: 'المبلغ', format: 'money' }],
              rows: [{ amount: 1 }],
            },
          }
        : {}),
    },
  });

describe('computeStepVisibility', () => {
  it('marks mid-turn narration intermediate but keeps the final answer', () => {
    const v = computeStepVisibility([
      msg({ id: 'u1', role: 'user', content: 'كم مبيعاتي؟' }),
      msg({ id: 'a1', role: 'assistant', content: 'سأبحث عن مبيعاتك الآن…' }),
      tool('t1'),
      msg({ id: 'a2', role: 'assistant', content: 'إجمالي المبيعات ٥٠٠٠' }),
    ]);
    expect(v.intermediateTextIds.has('a1')).toBe(true);
    expect(v.intermediateTextIds.has('a2')).toBe(false);
  });

  it('keeps only the LAST report of a turn as final', () => {
    const v = computeStepVisibility([
      msg({ id: 'u1', role: 'user', content: 'اعرض تقرير المبيعات' }),
      tool('t1', true),
      tool('t2', true),
      msg({ id: 'a1', role: 'assistant', content: 'هذا ملخص المبيعات' }),
    ]);
    expect(v.finalReportIds.has('t2')).toBe(true);
    expect(v.finalReportIds.has('t1')).toBe(false);
  });

  it('resets segments per user turn', () => {
    const v = computeStepVisibility([
      msg({ id: 'u1', role: 'user', content: 'تقرير أول' }),
      tool('t1', true),
      msg({ id: 'a1', role: 'assistant', content: 'النتيجة الأولى' }),
      msg({ id: 'u2', role: 'user', content: 'تقرير ثانٍ' }),
      msg({ id: 'a2', role: 'assistant', content: 'سأجلب الثاني…' }),
      tool('t2', true),
      msg({ id: 'a3', role: 'assistant', content: 'النتيجة الثانية' }),
    ]);
    expect(v.finalReportIds.has('t1')).toBe(true);
    expect(v.finalReportIds.has('t2')).toBe(true);
    expect(v.intermediateTextIds.has('a2')).toBe(true);
    expect(v.intermediateTextIds.has('a1')).toBe(false);
    expect(v.intermediateTextIds.has('a3')).toBe(false);
  });

  it('never marks error messages intermediate', () => {
    const v = computeStepVisibility([
      msg({ id: 'u1', role: 'user', content: 'x' }),
      msg({ id: 'e1', role: 'assistant', kind: 'error', content: 'فشل الاتصال' }),
      tool('t1'),
    ]);
    expect(v.intermediateTextIds.has('e1')).toBe(false);
  });
});
