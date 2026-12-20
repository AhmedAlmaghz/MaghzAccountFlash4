import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { electronPgAdapter, normalizeRow } from './electronPgAdapter';

/**
 * getCompany must distinguish "populated database, no session" (→ login
 * page) from "empty database" (→ onboarding). The typed RPC derives the
 * company from the session, so after a reload/DB-switch there is often no
 * session yet — and folding that 'Authentication required' into
 * 'No company found' sent every logged-out boot into the onboarding wizard
 * (wiping the completed flag), instead of the login page.
 */
const SURFACES = [
  'accounting',
  'inventory',
  'contacts',
  'crm',
  'manufacturing',
  'hr',
  'sales',
  'pos',
  'tax',
  'assets',
  'purchases',
  'audit',
  'core',
] as const;

function bridge(options: {
  getCompanyResult: unknown;
  hasCompanyResult?: unknown;
  withHasCompany?: boolean;
}) {
  const core: Record<string, unknown> = {
    getCompany: vi.fn(async () => options.getCompanyResult),
  };
  const db: Record<string, unknown> = {
    ping: vi.fn(async () => ({ success: true })),
    core,
  };
  for (const name of SURFACES) {
    if (!(name in db)) db[name] = {};
  }
  if (options.withHasCompany !== false) {
    db.hasCompany = vi.fn(async () => options.hasCompanyResult);
  }
  (window as unknown as Record<string, unknown>).electronDB = db;
  return db;
}

describe('electronPgAdapter.getCompany — auth failure vs empty database', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).electronDB;
  });

  it('returns the company row when the session is alive', async () => {
    bridge({
      getCompanyResult: { success: true, rows: [{ id: 'c1', name: 'Co' }] },
      hasCompanyResult: { success: true, exists: true },
    });
    const r = await electronPgAdapter.getCompany();
    expect(r).toEqual({ success: true, data: { id: 'c1', name: 'Co' } });
  });

  it('preserves Authentication required when the database is populated (→ login, not onboarding)', async () => {
    bridge({
      getCompanyResult: { success: false, error: 'Authentication required' },
      hasCompanyResult: { success: true, exists: true },
    });
    const r = await electronPgAdapter.getCompany();
    expect(r).toEqual({ success: false, error: 'Authentication required' });
  });

  it('reports No company found when the database is truly empty', async () => {
    bridge({
      getCompanyResult: { success: false, error: 'Authentication required' },
      hasCompanyResult: { success: true, exists: false },
    });
    const r = await electronPgAdapter.getCompany();
    expect(r).toEqual({ success: false, error: 'No company found' });
  });

  it('falls back to the legacy mapping when the bridge predates hasCompany', async () => {
    bridge({
      getCompanyResult: { success: false, error: 'Authentication required' },
      withHasCompany: false,
    });
    const r = await electronPgAdapter.getCompany();
    expect(r).toEqual({ success: false, error: 'No company found' });
  });
});

describe('electronPgAdapter.normalizeRow — text settings must survive numeric coercion', () => {
  it('keeps non-numeric text in a numeric-named column (settings.value)', () => {
    // Regression: settings.value is TEXT, but 'value' is also a numeric column
    // on opportunities. Blind Number() turned every saved setting into 0 on
    // desktop PG, so inventory/treasury/credit guardrails read back as defaults.
    const row = normalizeRow({
      key: 'policy.allow_negative_sale',
      value: 'true',
      category: 'policy',
    });
    expect(row.value).toBe('true');
    expect(row.key).toBe('policy.allow_negative_sale');
  });

  it('keeps mode strings, uuids, json and empty strings untouched', () => {
    expect(normalizeRow({ value: 'warn' }).value).toBe('warn');
    expect(normalizeRow({ value: '11111111-1111-1111-1111-111111111111' }).value).toBe('11111111-1111-1111-1111-111111111111');
    expect(normalizeRow({ value: '{"a":1}' }).value).toBe('{"a":1}');
    expect(normalizeRow({ value: '' }).value).toBe('');
    expect(normalizeRow({ value: '007' }).value).toBe('007');
  });

  it('still converts real numeric literals to numbers', () => {
    expect(normalizeRow({ value: '1250.5000' }).value).toBe(1250.5);
    expect(normalizeRow({ value: '0' }).value).toBe(0);
    expect(normalizeRow({ value: '-3' }).value).toBe(-3);
    expect(normalizeRow({ total_amount: '99.25' }).total_amount).toBe(99.25);
    expect(normalizeRow({ value: 42 }).value).toBe(42);
    expect(normalizeRow({ value: null }).value).toBeNull();
  });
});
