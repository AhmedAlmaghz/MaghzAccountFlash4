import { describe, it, expect } from 'vitest';
import {
  foldSearchText, scoreEntityText, scoreEntityFields, rankEntityList,
  cleanEntityQueryText, serverQueryVariants, analyzeEntityQuery, scoreTextHint,
} from './entityMatching';

describe('entityMatching — multilingual partial-name & code scoring', () => {
  it('folds Arabic letter variants and Latin diacritics (French/Spanish)', () => {
    expect(foldSearchText('شركة أحمد')).toBe('شركه احمد');
    expect(foldSearchText('Création Lumière')).toBe('creation lumiere');
    expect(foldSearchText('Niño Peña')).toBe('nino pena');
  });

  it('preserves decimal commas between digits instead of splitting them', () => {
    expect(foldSearchText('12,50 €')).toBe('12.50');
    expect(scoreEntityText('12,50', 'item 12.50').queryCoverage).toBe(1);
  });

  it('ranks partial single-token names high enough for unique auto-resolution (≥0.85)', () => {
    expect(scoreEntityText('محمد', 'محمد الأحمدي').score).toBeGreaterThanOrEqual(0.85);
    expect(scoreEntityText('الأحمدي', 'محمد الأحمدي').score).toBeGreaterThanOrEqual(0.85);
    expect(scoreEntityText('شركة الأمل', 'شركة الأمل للتجارة').score).toBeGreaterThanOrEqual(0.85);
  });

  it('matches order-insensitive multi-token fragments ("علي أحمد" finds "أحمد علي سالم")', () => {
    const s = scoreEntityText('علي أحمد', 'أحمد علي سالم');
    expect(s.score).toBeGreaterThanOrEqual(0.85);
  });

  it('never auto-matches generic commercial suffixes alone', () => {
    expect(analyzeEntityQuery('للتجارة').genericOnly).toBe(true);
    expect(scoreEntityText('للتجارة', 'الشجاع للتجارة').score).toBeLessThan(0.55);
    expect(scoreEntityText('company', 'Al Amin Trading Company').score).toBeLessThan(0.55);
  });

  it('handles Arabic preposition clitics ("لغدة" finds customer "غدة")', () => {
    expect(scoreEntityText('لغدة', 'غدة').score).toBeGreaterThanOrEqual(0.95);
  });

  it('handles cross-language names with accents ("Création Lumière" in "Société Création Lumière SARL")', () => {
    expect(scoreEntityText('Création Lumière', 'Société Création Lumière SARL').score).toBe(1);
  });

  it('matches codes/SKUs/barcodes exactly and NEVER matches short account code "1" inside prose', () => {
    const r = scoreEntityFields('SKU-77', { name: 'شوكلاتة داكنة', codes: ['PRD-77', 'SKU-77'] });
    expect(r.score).toBe(0.99);
    expect(r.matchKind).toBe('code');
    // Barcode passed in codes array also exact-matches.
    expect(scoreEntityFields('6281234567890', { name: 'عصير', codes: ['6281234567890'] }).score).toBe(0.99);
    // Short code '1' inside a long sentence must NOT give a 0.9 hit.
    expect(scoreEntityFields('سجل فاتورة بسعر 1200 ريال للعميل أحمد', { name: 'أصول متداولة', codes: ['1'] }).score).toBe(0);
  });

  it('matches phone numbers by trailing digits', () => {
    const r = scoreEntityFields('777123456', { name: 'عميل مجهول', phones: ['+967 777 123 456'] });
    expect(r.score).toBeGreaterThanOrEqual(0.97);
    expect(r.matchKind).toBe('phone');
  });

  it('rankEntityList puts exact/full matches ahead of weak partial overlaps (no single-token OR noise)', () => {
    const items = [
      { name: 'مؤسسة النور للتجارة' },
      { name: 'أحمد النور' },
      { name: 'شركة النور والأمل للتجارة والاستيراد' },
    ];
    const ranked = rankEntityList('أحمد النور', items, (i) => ({ name: i.name }));
    expect(ranked[0].item.name).toBe('أحمد النور');
  });

  it('cleanEntityQueryText & serverQueryVariants strip command/doc/currency words and keep fragments', () => {
    expect(cleanEntityQueryText('سجل فاتورة مبيعات للعميل أحمد بسعر 500 ريال')).toBe('احمد');
    const variants = serverQueryVariants('سجل فاتورة مبيعات للعميل أحمد بسعر 500 ريال', 3);
    expect(variants.length).toBeGreaterThan(0);
    expect(variants).not.toContain('500');
    expect(variants.every((v) => !v.includes('فاتورة'))).toBe(true);
  });

  it('scoreTextHint finds account inside free-text description ("سداد اشتراك الانترنت")', () => {
    const sNet = scoreTextHint('سداد اشتراك الانترنت', 'مصروفات الإنترنت والاتصالات');
    const sRent = scoreTextHint('سداد اشتراك الانترنت', 'مصروفات الإيجار');
    expect(sNet).toBeGreaterThan(sRent);
    expect(sNet).toBeGreaterThan(0.6);
  });
});
