/**
 * Recursive key-sorted stringify — key order never affects output.
 * Single source for read-cache keys, retry keys and batch idempotency.
 * `undefined` members are dropped. Non-finite numbers, bigints, functions,
 * symbols, invalid Dates and circular references degrade safely (no throw).
 */
export function stableStringify(value: unknown): string {
  const seen = new Set<unknown>();
  const encode = (v: unknown): string => {
    if (v === null) return 'null';
    if (v === undefined) return 'null';
    if (typeof v === 'bigint') return JSON.stringify(v.toString());
    if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    if (typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'string') return JSON.stringify(v);
    if (typeof v === 'function' || typeof v === 'symbol') return 'null';
    if (v instanceof Date) {
      const t = v.getTime();
      return Number.isFinite(t) ? JSON.stringify(v.toISOString()) : 'null';
    }
    if (Array.isArray(v)) {
      if (seen.has(v)) return 'null';
      seen.add(v);
      const out = `[${v.map(encode).join(',')}]`;
      seen.delete(v);
      return out;
    }
    if (typeof v === 'object') {
      if (seen.has(v)) return 'null';
      seen.add(v);
      const entries = Object.entries(v as Record<string, unknown>)
        .filter(([, val]) => val !== undefined && typeof val !== 'function' && typeof val !== 'symbol')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, val]) => `${JSON.stringify(k)}:${encode(val)}`);
      seen.delete(v);
      return `{${entries.join(',')}}`;
    }
    return 'null';
  };
  return encode(value);
}
