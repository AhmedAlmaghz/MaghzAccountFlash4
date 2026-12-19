import { describe, it, expect } from 'vitest';
import { localDateString, localToday, parseLocalDate, parseDateValue } from './date';

describe('local date helpers', () => {
  it('formats using local calendar components (never UTC)', () => {
    const d = new Date(2026, 7, 12, 23, 30, 0);
    expect(localDateString(d)).toBe('2026-08-12');
  });

  it('pads month and day', () => {
    expect(localDateString(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('returns empty string for invalid dates', () => {
    expect(localDateString(new Date(NaN))).toBe('');
  });

  it('localToday matches the local calendar day', () => {
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(localToday()).toBe(expected);
  });

  it('parseLocalDate returns local midnight, not UTC midnight', () => {
    const parsed = parseLocalDate('2026-08-12');
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(7);
    expect(parsed.getDate()).toBe(12);
    expect(parsed.getHours()).toBe(0);
    expect(parsed.getMinutes()).toBe(0);
  });

  it('parseLocalDate returns an invalid Date for non date-only input', () => {
    expect(isNaN(parseLocalDate('not-a-date').getTime())).toBe(true);
  });

  it('parseDateValue keeps date-only strings on their calendar day', () => {
    const d = parseDateValue('2026-08-12');
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(7);
    expect(d.getDate()).toBe(12);
  });

  it('parseDateValue keeps timestamps as real instants', () => {
    const iso = '2026-08-12T10:30:00.000Z';
    expect(parseDateValue(iso).getTime()).toBe(new Date(iso).getTime());
  });
});
