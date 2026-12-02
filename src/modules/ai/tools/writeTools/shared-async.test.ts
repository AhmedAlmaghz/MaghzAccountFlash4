import { describe, expect, it } from 'vitest';
import { summarizeDocLines, summarizeDocLinesAsync } from './shared';

const validLine = [{ productId: 'p1', quantity: 2, unitPrice: 100 }];

describe('summarizeDocLinesAsync — P0-3', () => {
  it('falls back to synchronous pre-VAT estimate without companyId', async () => {
    const s = await summarizeDocLinesAsync('فاتورة', validLine);
    expect(s).toContain('الإجمالي قبل الضريبة');
    expect(s).toContain('1 أصناف');
    // sync version unaffected
    expect(summarizeDocLines('فاتورة', validLine)).toContain('الإجمالي قبل الضريبة');
  });

  it('surfaces invalid lines instead of hiding them', async () => {
    const s = await summarizeDocLinesAsync('فاتورة', [{ quantity: 1, unitPrice: 100 }], { companyId: 'c1' });
    expect(s).toMatch(/productId|صنف|مطلوب/);
  });

  it('sync summarizeDocLines remains available', () => {
    expect(summarizeDocLines('x', [])).toContain('0 أصناف');
  });
});
