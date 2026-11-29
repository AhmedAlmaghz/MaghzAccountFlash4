/**
 * Pure aggregate helpers for professional reports.
 */
export type AggRow = object;

export function pickNum(row: AggRow | null | undefined, key: string): number {
  const v = (row as Record<string, unknown> | null)?.[key as string];
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function sumCol<T extends AggRow>(rows: T[], key: string): number {
  return rows.reduce((acc, r) => acc + pickNum(r, key), 0);
}

export function percentOf(part: number, whole: number): number {
  if (!whole || whole <= 0) return 0;
  return Math.round((part / whole) * 1000) / 10;
}
