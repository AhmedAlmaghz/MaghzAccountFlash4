import { describe, it, expect } from 'vitest';
import { summarizeResult, compactToolResultForLlm } from './resultCards';

describe('summarizeResult — empty-search fallback visibility', () => {
  // Real session 2026-09-10: search.accounts found nothing for "إنترنت"
  // and the card showed only "❌ لا توجد نتائج." — the expense-account
  // suggestions the tool had computed never reached the user's eyes.
  it('renders fallback suggestions on the card, not just the miss marker', () => {
    const s = summarizeResult({
      matches: [],
      totalMatches: 0,
      suggestions: [
        { id: 'a1', code: '52301', name: 'مصروفات متنوعة', type: 'expense' },
        { id: 'a2', code: '52201', name: 'مصروفات الإيجار', type: 'expense' },
      ],
      suggestionNote: 'اختر أنسب حساب وسجّل عليه.',
    });
    expect(s).toContain('❌ لا توجد نتائج.');
    expect(s).toContain('مصروفات متنوعة');
    expect(s).toContain('52301');
    expect(s).toContain('اختر أنسب حساب وسجّل عليه.');
  });

  it('carries the default creation tip when nothing specific is suggested', () => {
    // صفر نتائج بلا اقتراح مخصص يقترح أداة الإنشاء أو السؤال — لا بحث أبدِ
    // (الجلسة 2026-09-14: 15 بحثاً عن "كنافة" دون اقتراح إنشاء).
    const s = summarizeResult({ matches: [], totalMatches: 0 });
    expect(s).toContain('❌ لا توجد نتائج.');
    expect(s).toContain('أداة الإنشاء');
    expect(s).toContain('أتريد إنشاءه؟');
  });

  it('still renders normal match tables untouched', () => {
    const s = summarizeResult({
      matches: [{ id: 'c1', name: 'شركة الأمل' }],
      totalMatches: 1,
    });
    expect(s).toContain('شركة الأمل');
    expect(s).not.toContain('لا توجد نتائج');
  });

  it('never emits [object Object] for stat payloads with detail arrays (live 2026-10-02)', () => {
    const s = summarizeResult({
      total: 10,
      products: [
        { code: 'PRD-0001', name: 'شوكلاتة صغير' },
        { code: 'PRD-0002', name: 'شوكلاتة كبير' },
      ],
    });
    expect(s).not.toContain('[object Object]');
    expect(s).toContain('شوكلاتة صغير');
  });

  it('never emits [object Object] for plain arrays of objects', () => {
    const s = summarizeResult([{ a: 1 }, { b: 2 }]);
    expect(s).not.toContain('[object Object]');
  });

  it('renders totals beside detail rows as counts, not currency (live 2026-10-02)', () => {
    const s = summarizeResult({
      total: 4,
      invoices: [
        { number: 'PINV-0001', total: 100 },
        { number: 'PINV-0002', total: 200 },
      ],
    });
    expect(s).toContain('عدد النتائج: 4');
    expect(s).not.toMatch(/الإجمالي: ٤/);
  });

  it('still renders money totals with currency when no detail rows exist', () => {
    const s = summarizeResult({ total: 1500 });
    expect(s).toContain('ر.ي');
  });

  it('renders the tool-discovery card as names+labels, not schema dumps', () => {
    const s = summarizeResult({
      query: 'راتب',
      found: 1,
      toolNames: ['hr.get_payroll_runs'],
      matches: [
        { name: 'hr.get_payroll_runs', labelAr: 'مسير الرواتب', dangerLevel: 'read', parameters: { type: 'object' } },
      ],
      note: 'الأدوات أعلاه أصبحت ضمن أدواتك المعلنة.',
    });
    expect(s).toContain('مسير الرواتب');
    expect(s).toContain('hr.get_payroll_runs');
    expect(s).not.toContain('parameters');
    expect(s).not.toContain('[object Object]');
  });

  it('renders the empty-query discovery browse summary', () => {
    const s = summarizeResult({
      visibleCount: 2,
      domains: [{ domain: 'sales', count: 1 }, { domain: 'inventory', count: 1 }],
      hint: 'مرّر كلمة مفتاحية في query للعثور على الأداة المناسبة.',
    });
    expect(s).toContain('2 أداة متاحة');
    expect(s).toContain('sales (1)');
    expect(s).toContain('query');
  });
});

describe('compactToolResultForLlm — complete results, never a silent first-3 sample', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${String(i).padStart(3, '0')}`);

  it('keeps ALL rows of a large list (compacted), not just the first 3', () => {
    const invoices = ids(60).map((id, i) => ({
      id,
      invoiceNumber: `INV-${String(i + 1).padStart(4, '0')}`,
      customerName: 'عميل طويل الاسم '.repeat(4),
      status: 'draft',
      totalAmount: 1000 + i,
      notes: 'ملاحظة طويلة جداً '.repeat(20),
      company_id: 'co1',
      created_at: '2026-01-01',
    }));
    const text = compactToolResultForLlm({ total: 60, invoices });
    for (const id of ids(60)) expect(text).toContain(id);
    // audit plumbing stays stripped
    expect(text).not.toContain('company_id');
  });

  it('on a truly huge list keeps a fitted prefix AND every id in *Ids with explicit totals', () => {
    const rows = ids(400).map((id, i) => ({
      id,
      invoiceNumber: `INV-${String(i + 1).padStart(5, '0')}`,
      customerName: 'شركة تجارية طويلة الاسم '.repeat(5),
      status: 'draft',
      totalAmount: 123456 + i,
      notes: 'وصف تفصيلي '.repeat(40),
    }));
    const text = compactToolResultForLlm({ total: 400, invoices: rows });
    expect(text).toContain('invoicesTotal');
    expect(text).toContain('invoicesIds');
    expect(text).toContain('id-000');
    expect(text).toContain('id-299');
    expect(text.length).toBeLessThan(14000);
  });

  it('keeps small payloads untouched inside the untrusted-data fence', () => {
    const text = compactToolResultForLlm({ matches: [{ id: 'a1', name: 'عميل' }], totalMatches: 1 });
    expect(text).toContain('BEGIN_UNTRUSTED_DATA');
    expect(text).toContain('"id":"a1"');
  });

  it('renders unknown object shapes readably instead of a 200-char JSON stub', () => {
    const s = summarizeResult({
      period: '2026-12',
      summaryNote: 'ملاحظة',
      rows: [
        { code: 'A', amount: 10 },
        { code: 'B', amount: 20 },
      ],
    });
    expect(s).toContain('A');
    expect(s).toContain('B');
    expect(s).toContain('ملاحظة');
  });
});
