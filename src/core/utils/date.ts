/**
 * Local-calendar date helpers.
 *
 * `new Date().toISOString().slice(0, 10)` is UTC: in GMT+3 it reports
 * YESTERDAY between 00:00 and 03:00 local time, silently back-dating
 * documents, default report filters, and due dates by one day (and in
 * negative offsets it skips the last hours of the local day). Every
 * "today" / date-only default must use LOCAL calendar components — the
 * same rule as `toDateString` in `core/utils/mapPgRow`.
 */

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Format a Date as YYYY-MM-DD using LOCAL calendar components. */
export function localDateString(date: Date): string {
  if (isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Today's date as YYYY-MM-DD using LOCAL calendar components. */
export function localToday(): string {
  return localDateString(new Date());
}

/**
 * Parse a YYYY-MM-DD string into a Date at LOCAL midnight.
 * `new Date('2026-08-12')` parses as UTC midnight, which is the previous
 * day in negative UTC offsets — never use it for date-only values.
 * Returns an invalid Date when the input is not a date-only string.
 */
export function parseLocalDate(value: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || '').trim());
  if (!m) return new Date(NaN);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/**
 * Parse a date-like string for DISPLAY: date-only values (`YYYY-MM-DD`) are
 * parsed at LOCAL midnight so they never render as the previous day in
 * negative UTC offsets; full timestamps keep their instant semantics.
 */
export function parseDateValue(value: string): Date {
  const s = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return parseLocalDate(s);
  return new Date(s);
}
