import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveEntities, ENTITY_SAME_THRESHOLD, ENTITY_MISSING_THRESHOLD } from './entityService';
import { scoreEntityText } from './entityMatching';

vi.mock('../entityResolver', () => ({
  searchEntities: vi.fn(),
}));

import { searchEntities } from '../entityResolver';

const mockedSearch = vi.mocked(searchEntities);

function match(id: string, name: string, confidence: number) {
  return { type: 'customer', id, name, labelAr: 'عميل', confidence } as never;
}

describe('entity thresholds & partial-name calibration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pins the cutoff constants (change deliberately, never by drift)', () => {
    expect(ENTITY_SAME_THRESHOLD).toBe(0.85);
    expect(ENTITY_MISSING_THRESHOLD).toBe(0.55);
  });

  it('auto-executes full-name hits (exact, normalized-equal, codes and typos)', async () => {
    const cases: Array<{ q: string; score: number }> = [
      { q: 'الشجاع للتجارة', score: scoreEntityText('الشجاع للتجارة', 'الشجاع للتجارة').score },
      { q: 'شركه الامل للتجاره', score: scoreEntityText('شركه الامل للتجاره', 'شركة الأمل للتجارة').score },
      { q: 'الشوجاع للتجاره', score: scoreEntityText('الشوجاع للتجاره', 'الشجاع للتجارة').score },
    ];
    for (const [i, { score }] of cases.entries()) {
      expect(score).toBeGreaterThanOrEqual(ENTITY_SAME_THRESHOLD);
      mockedSearch.mockResolvedValueOnce([match('c1', ['الشجاع للتجارة', 'شركة الأمل للتجارة', 'الشجاع للتجارة'][i], score)]);
      const [r] = await resolveEntities([{ text: cases[i].q, kind: 'customer' }], 'co1', { jevFallback: false });
      expect(r.status).toBe('same');
      expect(r.id).toBe('c1');
    }
  });

  it('scores a partial name / legal-suffix-omitted query high enough to resolve when unique', async () => {
    const s = scoreEntityText('شركة الأمل', 'شركة الأمل للتجارة').score;
    expect(s).toBeGreaterThanOrEqual(ENTITY_SAME_THRESHOLD);
    mockedSearch.mockResolvedValue([match('c1', 'شركة الأمل للتجارة', s)]);
    const [r] = await resolveEntities([{ text: 'شركة الأمل', kind: 'customer' }], 'co1', { jevFallback: false });
    expect(r.status).toBe('same');
  });

  it('scores a single distinctive fragment ("الأحمدي") high for partial-name lookup', () => {
    const s = scoreEntityText('الأحمدي', 'محمد الأحمدي').score;
    expect(s).toBeGreaterThanOrEqual(ENTITY_SAME_THRESHOLD);
  });

  it('never auto-executes a generic commercial suffix alone (substring trap)', async () => {
    const s = scoreEntityText('للتجارة', 'الشجاع للتجارة').score;
    expect(s).toBeLessThan(ENTITY_SAME_THRESHOLD);
    mockedSearch.mockResolvedValue([match('c1', 'الشجاع للتجارة', s)]);
    const [r] = await resolveEntities([{ text: 'للتجارة', kind: 'customer' }], 'co1', { jevFallback: false });
    expect(r.status).not.toBe('same');
  });

  it('asks on near-tie twins (multiple partial-name matches) even at high scores', async () => {
    mockedSearch.mockResolvedValue([
      match('c1', 'الحمادي للتجارة', 0.95),
      match('c2', 'الحمادي للتجارة فرع', 0.93),
    ]);
    const [r] = await resolveEntities([{ text: 'الحمادي', kind: 'customer' }], 'co1', { jevFallback: false });
    expect(r.status).toBe('confirm');
    expect(r.candidates.length).toBeGreaterThanOrEqual(2);
  });

  it('reports missing for unrelated weak text without auto-creating', async () => {
    mockedSearch.mockResolvedValue([match('c9', 'اسم بعيد تماما', 0.2)]);
    const [r] = await resolveEntities([{ text: 'كيان غير موجود أصلا', kind: 'customer' }], 'co1', { jevFallback: false });
    expect(r.status).toBe('missing');
    expect(r.id).toBeNull();
  });
});
