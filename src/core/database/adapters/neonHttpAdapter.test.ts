import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockNeon = vi.fn();

vi.mock('@neondatabase/serverless', () => ({
  neon: (...args: unknown[]) => mockNeon(...args),
}));

import { neonHttpAdapter, configureNeonHttp, resetNeonHttp, applyMigrateTimeout, MIGRATE_TIMEOUT_MS } from './neonHttpAdapter';

const URL = 'postgres://user:s3cret@ep-x.aws.neon.tech:5432/appdb';

function fakeSql(impl: (sqlText: string, params?: unknown[]) => Promise<unknown[]>) {
  const query = vi.fn(impl);
  const fn = Object.assign(query, {
    query,
    transaction: vi.fn(async (qs: Promise<unknown[]>[]) => Promise.all(qs)),
  });
  return fn;
}

beforeEach(() => {
  resetNeonHttp();
  mockNeon.mockReset();
});

describe('configureNeonHttp', () => {
  it('rejects empty input', () => {
    expect(() => configureNeonHttp('  ')).toThrow(/empty/);
  });
  it('rebinds only when the url or the timeout budget changes', async () => {
    mockNeon.mockReturnValue(fakeSql(async () => []));
    configureNeonHttp(URL);
    configureNeonHttp(URL);
    expect(mockNeon).toHaveBeenCalledTimes(1);
    applyMigrateTimeout();
    expect(mockNeon).toHaveBeenCalledTimes(2);
    // Cold Neon routinely needs over two minutes on first touch: the setup
    // budget must clear that or every cold migrate dies as TimeoutError.
    expect(MIGRATE_TIMEOUT_MS).toBe(180_000);
    // ...but the budget must NEVER ride into the driver as a shared
    // AbortSignal: one expiring signal aborts every later fetch instantly
    // ("TimeoutError: signal timed out" ~60s after load, fixed only by
    // reload). Deadlines are enforced per call by the adapter instead.
    const opts = mockNeon.mock.calls[1][1] as Record<string, unknown>;
    expect(JSON.stringify(opts)).not.toContain('signal');
  });
  it('unconfigured adapter fails with guidance, not a crash', async () => {
    const r = await neonHttpAdapter.query('SELECT 1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not configured/);
  });
});

describe('query', () => {
  it('returns normalized rows', async () => {
    mockNeon.mockReturnValue(fakeSql(async () => [{ total_amount: '1500.50', name: 'x' }]));
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.query<{ total_amount: number }>('SELECT * FROM t WHERE a = $1', ['v']);
    expect(r.success).toBe(true);
    expect(r.rows?.[0]?.total_amount).toBe(1500.5);
    expect(mockNeon).toHaveBeenCalledTimes(1);
  });
  it('maps driver errors to {success:false}', async () => {
    mockNeon.mockReturnValue(
      fakeSql(async () => {
        throw new Error('relation "nope" does not exist');
      }),
    );
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.query('SELECT * FROM nope');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/does not exist/);
  });
  it('redacts the password if it ever appears in an error', async () => {
    mockNeon.mockReturnValue(
      fakeSql(async () => {
        throw new Error('auth failed, tried password s3cret against db');
      }),
    );
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.query('SELECT 1');
    expect(r.success).toBe(false);
    expect(r.error).not.toContain('s3cret');
    expect(r.error).toContain('****');
  });
});

describe('getLedger (regression: must run on NEON, not local PGlite)', () => {
  it('rebinds the shared statement to this adapter and scopes je+t by company', async () => {
    const seen: string[] = [];
    mockNeon.mockReturnValue(
      fakeSql(async (sqlText) => {
        seen.push(sqlText);
        return [];
      }),
    );
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.getLedger({
      accountId: '00000000-0000-0000-0000-0000000000aa',
      companyId: '00000000-0000-0000-0000-000000000001',
    });
    expect(r.success).toBe(true);
    // The statement MUST reach the Neon driver (fakeSql capture). The old
    // bare `pgliteAdapter.getLedger(payload)` call queried the local
    // embedded DB instead — every account statement came back empty/zero.
    expect(seen.length).toBeGreaterThan(0);
    const sql = seen.join('\n');
    expect(sql).toMatch(/je\.company_id\s*=\s*\$2/);
    expect(sql).toMatch(/t\.company_id\s*=\s*\$2/);
  });
});

describe('transaction', () => {
  it('runs as a single driver transaction', async () => {
    const fn = fakeSql(async (s) => [{ ran: s }]);
    mockNeon.mockReturnValue(fn);
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.transaction([
      { sql: 'INSERT INTO a VALUES ($1)', params: [1] },
      { sql: 'UPDATE b SET x = $1', params: [2] },
    ]);
    expect(r.success).toBe(true);
    expect(fn.transaction).toHaveBeenCalledTimes(1);
    expect(r.results).toHaveLength(2);
  });
});

describe('ping', () => {
  it('reports the database name', async () => {
    mockNeon.mockReturnValue(fakeSql(async () => [{ db: 'appdb' }]));
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.ping();
    expect(r).toEqual({ success: true, db: 'appdb' });
  });
});

describe('updateConfig', () => {
  it('binds a DATABASE_URL', async () => {
    mockNeon.mockReturnValue(fakeSql(async () => [{ db: 'appdb' }]));
    const r = await neonHttpAdapter.updateConfig({ databaseUrl: URL });
    expect(r.success).toBe(true);
    const ping = await neonHttpAdapter.ping();
    expect(ping.success).toBe(true);
  });
  it('is a harmless no-op without a URL', async () => {
    const r = await neonHttpAdapter.updateConfig({});
    expect(r.success).toBe(true);
  });
});

describe('clearAll', () => {
  it('requires confirmation', async () => {
    const r = await neonHttpAdapter.clearAll({});
    expect(r.success).toBe(false);
  });
  it('truncates every public table in one transaction', async () => {
    const fn = fakeSql(async (s) => (s.includes('pg_tables') ? [{ tablename: 't1' }, { tablename: 't2' }] : []));
    mockNeon.mockReturnValue(fn);
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.clearAll({ confirm: true });
    expect(r.success).toBe(true);
    expect(fn.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('getCompany', () => {
  it('returns the first company row', async () => {
    mockNeon.mockReturnValue(fakeSql(async () => [{ id: 'c1', name: 'Co' }]));
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.getCompany();
    expect(r).toEqual({ success: true, data: { id: 'c1', name: 'Co' } });
  });
  it('reports no company on empty', async () => {
    mockNeon.mockReturnValue(fakeSql(async () => []));
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.getCompany();
    expect(r.success).toBe(false);
  });
});

describe('seedDefault', () => {
  it('fails fast when the remote schema cannot be ensured', async () => {
    mockNeon.mockReturnValue(
      fakeSql(async () => {
        throw new Error('connection refused');
      }),
    );
    configureNeonHttp(URL);
    const r = await neonHttpAdapter.seedDefault('admin1234');
    expect(r.success).toBe(false);
    expect(r.error).toBeTruthy();
    // Slow by design: the wake ladder sleeps through its budget (plus one
    // 2s adapter retry per probe) before admitting defeat. Pin the budget
    // explicitly so CI fails on hangs instead of the default 5s timeout.
  }, 120000);
});

describe('cold-start resilience (interactive path)', () => {
  // The module stamps activity on every success, so one leading success
  // suppresses the background warmup below and keeps call counts exact.
  async function prewarm() {
    mockNeon.mockReturnValue(fakeSql(async () => [{ ok: 1 }]));
    configureNeonHttp(URL);
    await neonHttpAdapter.query('SELECT 1');
  }

  async function rebind(fn: ReturnType<typeof fakeSql>) {
    resetNeonHttp();
    mockNeon.mockReturnValue(fn);
    configureNeonHttp(URL);
  }

  it('retries once on timeout then succeeds', async () => {
    await prewarm();
    let calls = 0;
    const fn = fakeSql(async () => {
      calls += 1;
      if (calls === 1) throw new Error('TimeoutError: signal timed out');
      return [{ ok: 1 }];
    });
    await rebind(fn);
    const r = await neonHttpAdapter.query('SELECT 2');
    expect(r.success).toBe(true);
    expect(calls).toBe(2);
  });

  it('never replays PG errors (fail fast, exactly once)', async () => {
    await prewarm();
    let calls = 0;
    const fn = fakeSql(async () => {
      calls += 1;
      throw new Error('duplicate key value violates unique constraint "u"');
    });
    await rebind(fn);
    const r = await neonHttpAdapter.query('INSERT INTO t VALUES (1)');
    expect(r.success).toBe(false);
    expect(calls).toBe(1);
  });

  it('retries a timed-out transaction batch once', async () => {
    await prewarm();
    let calls = 0;
    const fn = fakeSql(async () => {
      calls += 1;
      if (calls === 1) throw new Error('fetch failed');
      return [];
    });
    await rebind(fn);
    const r = await neonHttpAdapter.transaction([{ sql: 'SELECT 1' }]);
    expect(r.success).toBe(true);
    expect(fn.transaction).toHaveBeenCalledTimes(2);
  });

  it('warms an idle compute in the background without delaying the real query', async () => {
    vi.resetModules();
    const fresh = await import('./neonHttpAdapter');
    const seen: string[] = [];
    mockNeon.mockReturnValue(
      fakeSql(async (s: string) => {
        seen.push(s);
        return [{ db: 'appdb' }];
      }),
    );
    fresh.configureNeonHttp(URL);
    const r = await fresh.neonHttpAdapter.ping();
    expect(r.success).toBe(true);
    expect(seen).toContain('SELECT 1');
    expect(seen.some((s) => s.includes('current_database'))).toBe(true);
  });

  it('hands the driver no expiring signal (per-call deadlines instead)', async () => {
    // Regression lock for the 60s wall: the driver used to receive ONE
    // AbortSignal.timeout() at configure time, then aborted EVERY later
    // fetch instantly ("TimeoutError: signal timed out" until reload).
    // A cooperative mock cannot reproduce the expiry, so this pins the
    // contract directly: no signal object may cross into driver config.
    mockNeon.mockReturnValue(fakeSql(async () => [{ ok: 1 }]));
    configureNeonHttp(URL);
    expect(mockNeon).toHaveBeenCalledTimes(1);
    const opts = mockNeon.mock.calls[0][1] as { fetchOptions?: { signal?: unknown } };
    expect(opts?.fetchOptions?.signal).toBeUndefined();
    // ...while ordinary queries still flow through the fresh per-call budget.
    const r = await neonHttpAdapter.query('SELECT 1');
    expect(r.success).toBe(true);
  });
});
