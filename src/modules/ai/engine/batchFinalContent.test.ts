import { describe, it, expect } from 'vitest';
import { composeBatchFinalContent } from './batchQueue';

describe('composeBatchFinalContent (Phase-8 extraction)', () => {
  it('done: plain completion line', () => {
    const s = composeBatchFinalContent({ status: 'done', items: [] }, 'أُنجز 3 — فشل 0');
    expect(s).toContain('اكتملت الدفعة');
    expect(s).not.toContain('— فشل:');
  });

  it('partial: names the failures with reasons and the repair suggestion', () => {
    const s = composeBatchFinalContent(
      {
        status: 'partial',
        items: [
          { seq: 0, toolName: 'inventory.create_product', label: 'كنافة', status: 'failed', lastError: 'بيانات ناقصة: السعر مفقود' },
          { seq: 1, toolName: 'sales.create_invoice', label: 'فاتورة', status: 'done' },
        ],
      },
      'أُنجز 1 — فشل 1',
    );
    expect(s).toContain('جزئياً');
    expect(s).toContain('كنافة');
    expect(s).toContain('بيانات ناقصة');
    expect(s).toContain('أعد الفاشلة');
  });

  it('stopped statuses point at resume', () => {
    const s = composeBatchFinalContent({ status: 'paused', items: [] }, 'أُنجز 1 — متبقٍ 2');
    expect(s).toContain('توقفت الدفعة (paused)');
    expect(s).toContain('تابع');
  });

  it('caps named failures at 6', () => {
    const items = Array.from({ length: 9 }, (_, i) => ({
      seq: i, toolName: 'x.y', label: `عنصر ${i}`, status: 'failed', lastError: 'boom',
    }));
    const s = composeBatchFinalContent({ status: 'partial', items }, 'line');
    expect(s).toContain('عنصر 5');
    expect(s).not.toContain('عنصر 8');
  });
});
