/**
 * Sandbox compute-minute metering — links `job.result.usage.activeCpuDurationMs`
 * (and wall time on failure) to `cp_usage_events` (`sandbox.compute`), and
 * enforces the monthly `limits.sandboxMinutes` quota at job submission.
 *
 * Covered on:
 *  - pure helpers + memory store + worker metering + app `/api/jobs` handler
 *  - real PostgreSQL store (temp DB created/dropped; skipped when unreachable):
 *    persistence across instances and idempotent concurrent metering.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  SANDBOX_USAGE_KIND,
  periodOf,
  computeUsageKey,
  billableComputeMs,
  buildComputeUsageEvent,
  createComputeMeter,
} from '../../../docs_dev/vercel-platform/control-plane/computeUsage.mjs';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createMemoryStore, createPgStore, ensureControlPlaneSchema } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createJobWorker } from '../../../docs_dev/vercel-platform/control-plane/worker.mjs';
import { createPlatformClient } from './platformClient.js';
import { createJobsHandler } from './jobs.js';
import { issueRelayToken } from '../relayAuth.js';

const { Client, Pool } = pg;

const SERVICE_TOKEN = 'compute-usage-service-token-0123456789';
const SIGNING_SECRET = 'compute-usage-signing-secret-0123456789';
const BASE_DOMAIN = 'maghz.test';
const RELAY_SECRET = 'compute-usage-relay-secret-0123456789abcdef';
const ENV = { MAGHZ_RELAY_SECRET: RELAY_SECRET };

function loadEnvFile() {
  const out = {};
  const file = join(process.cwd(), '.env.local');
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim();
  }
  return out;
}

function resolveDbConfig() {
  const file = loadEnvFile();
  const pick = (key, fallback) => process.env[key] || file[key] || fallback;
  return {
    host: pick('DB_HOST', 'localhost'),
    port: Number(pick('DB_PORT', '5432')),
    user: pick('DB_USER', 'postgres'),
    password: pick('DB_PASSWORD', ''),
    maintenanceDb: pick('DB_NAME', 'postgres'),
  };
}

async function probe(cfg) {
  const client = new Client({ ...cfg, database: cfg.maintenanceDb, connectionTimeoutMillis: 2500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch {
    try { await client.end(); } catch { /* ignore */ }
    return false;
  }
}

const DB_URL = 'postgres://tenant:secret@db.internal:5432/ten_cu';

function makeTenant(overrides = {}) {
  return {
    id: 'ten_cu',
    slug: 'cu',
    name: 'Compute Co',
    status: 'active',
    dbUrl: DB_URL,
    domains: [],
    plan: { id: 'pro', name: 'Pro' },
    features: { ai: true, sandboxJobs: true },
    limits: { users: 10, sandboxMinutes: 30 },
    ai: { models: ['m'] },
    wallet: { allowanceUsd: 1, usedUsd: 0 },
    ...overrides,
  };
}

async function startPlane({ store = null, tenants = [], now } = {}) {
  const plane = createControlPlane({
    store,
    tenants,
    serviceToken: SERVICE_TOKEN,
    signingSecret: SIGNING_SECRET,
    baseDomain: BASE_DOMAIN,
    ...(now ? { now } : {}),
  });
  const server = http.createServer((req, res) => {
    plane.handle(req, res).catch((err) => {
      console.error('[compute-usage-test] plane error:', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
      }
      res.end(JSON.stringify({ ok: false, error: 'internal' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = createPlatformClient({
    env: {
      APP_MODE: 'managed',
      PLATFORM_URL: `http://127.0.0.1:${port}`,
      PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
      MANAGED_BASE_DOMAIN: BASE_DOMAIN,
      NODE_ENV: 'test',
    },
    ...(now ? { now } : {}),
  });
  return { plane, server, client, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** App-side `/api/jobs` handler backed by the real platform client. */
function makeAppJobsHandler(client, now = () => Date.now()) {
  const runtime = {
    enabled: true,
    misconfigured: false,
    platform: client,
    resolveHost: async (host) => {
      const res = await client.getRuntimeContext(host || 'cu.maghz.test');
      if (!res.ok || !res.data) return { ok: false, status: 503 };
      return { ok: true, host, ...res.data };
    },
  };
  return createJobsHandler({ runtime, env: ENV, now });
}

function callAppJobs(handler, body, { userId = 'u1', nowMs = Date.now() } = {}) {
  const token = issueRelayToken(
    { databaseUrl: DB_URL, userId, companyId: 'c1', role: 'admin', permissions: ['inventory.create', 'ai.use', 'reports.export'] },
    ENV,
    nowMs,
  );
  const out = { status: 0, body: null };
  const res = {
    status(code) { out.status = code; return { json(b) { out.body = b; } }; },
    setHeader() {},
  };
  return handler.handle({ method: 'POST', url: '/api/jobs', body, headers: { host: 'cu.maghz.test', authorization: `Bearer ${token}` } }, res)
    .then(() => out);
}

describe('computeUsage — pure helpers and memory store', () => {
  it('computes period bucket (UTC) and billable duration priority (cpu > wall > estimate)', () => {
    expect(periodOf(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('2026-12');
    expect(periodOf(Date.UTC(2027, 0, 1, 0, 0, 0))).toBe('2027-01');

    expect(billableComputeMs({ result: { usage: { activeCpuDurationMs: 90_000 } }, startedAt: 0, finishedAt: 600_000 })).toEqual({ ms: 90_000, basis: 'cpu' });
    expect(billableComputeMs({ result: null, startedAt: 1000, finishedAt: 61_000 })).toEqual({ ms: 60_000, basis: 'wall' });
    expect(billableComputeMs({ result: null, startedAt: 0, finishedAt: 0, estMinutes: 4 })).toEqual({ ms: 240_000, basis: 'estimate' });

    const ev = buildComputeUsageEvent({ id: 'job_a', tenantId: 't1', estMinutes: 2, startedAt: 0 }, { result: { usage: { activeCpuDurationMs: 1 } }, finishedAt: Date.UTC(2026, 11, 5) });
    expect(ev.kind).toBe(SANDBOX_USAGE_KIND);
    expect(ev.idempotencyKey).toBe(computeUsageKey('job_a'));
    expect(ev.qty).toBe(1); // minimum 1 minute even for 1ms CPU
    expect(ev.period).toBe('2026-12');
    expect(buildComputeUsageEvent(null)).toBeNull();
    expect(buildComputeUsageEvent({ id: 'x' })).toBeNull(); // no tenantId
  });

  it('memory getComputeUsage sums only sandbox.compute events for the tenant and period', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    const meter = createComputeMeter({ store });
    expect(store.getComputeUsage('ten_cu', '2026-12')).toBe(0);

    const r1 = await meter({ id: 'j1', tenantId: 'ten_cu', startedAt: 0, estMinutes: 5 }, { result: { usage: { activeCpuDurationMs: 61_000 } }, finishedAt: Date.UTC(2026, 11, 10) });
    expect(r1.recorded).toBe(true);
    expect(r1.event.qty).toBe(2); // 61s → ceil = 2
    // Re-metering the same job is a no-op (idempotency key).
    const r2 = await meter({ id: 'j1', tenantId: 'ten_cu', startedAt: 0, estMinutes: 5 }, { result: { usage: { activeCpuDurationMs: 61_000 } }, finishedAt: Date.UTC(2026, 11, 10) });
    expect(r2.recorded).toBe(false);
    expect(store.getComputeUsage('ten_cu', '2026-12')).toBe(2);
    // Other periods / other tenants do not leak in.
    expect(store.getComputeUsage('ten_cu', '2027-01')).toBe(0);
    expect(store.getComputeUsage('ten_other', '2026-12')).toBe(0);

    // Non-compute usage events of the same store are ignored by getComputeUsage.
    await store.recordUsage([{ idempotencyKey: 'ai:1', tenantId: 'ten_cu', kind: 'ai.tokens', qty: 500, at: new Date().toISOString(), period: '2026-12' }]);
    expect(store.getComputeUsage('ten_cu', '2026-12')).toBe(2);
  });

  it('worker meters completed jobs from CPU usage and failed jobs from wall time', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    let clock = 1_000_000;
    const now = () => clock;
    const events = [];
    const worker = createJobWorker({
      store,
      handlers: {
        'report-export': async () => {
          clock += 5_000; // 5s wall
          return { ok: true, usage: { activeCpuDurationMs: 120_000 } }; // 2 CPU minutes
        },
        'excel-import': async () => {
          clock += 61_000; // 61s wall before failing
          throw new Error('boom');
        },
      },
      meterJob: createComputeMeter({ store }),
      now,
      onEvent: (e) => events.push(e.type),
    });

    await store.createJob({ requestId: 'r_ok', job: { id: 'job_ok', tenantId: 'ten_cu', kind: 'report-export', estMinutes: 2, status: 'queued', createdAt: clock } });
    await store.createJob({ requestId: 'r_fail', job: { id: 'job_fail', tenantId: 'ten_cu', kind: 'excel-import', estMinutes: 2, status: 'queued', createdAt: clock } });

    const done = await worker.runOnce();
    const failed = await worker.runOnce();
    expect(done.status).toBe('completed');
    expect(failed.status).toBe('failed');
    expect(store.getComputeUsage('ten_cu', periodOf(clock))).toBe(4); // 2 CPU + ceil(61s)=2 wall
    expect(worker.inspect().stats.metered).toBe(2);
    expect(events).toContain('job-metered');
  });

  it('a failing meterJob never un-completes a finished job (isolated, reported via event)', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    const types = [];
    const worker = createJobWorker({
      store,
      handlers: { 'report-export': async () => ({ ok: true }) },
      meterJob: async () => { throw new Error('meter store down'); },
      onEvent: (e) => types.push(e.type),
    });
    await store.createJob({ requestId: 'r1', job: { id: 'job_iso', tenantId: 'ten_cu', kind: 'report-export', estMinutes: 1, status: 'queued', createdAt: 1 } });
    const out = await worker.runOnce();
    expect(out.status).toBe('completed');
    expect(worker.inspect().stats.meterErrors).toBe(1);
    expect(types).toContain('job-meter-error');
  });
});

describe('computeUsage — control plane quota and app /api/jobs over HTTP', () => {
  it('context exposes usage.sandbox and /api/jobs enforces the monthly quota end-to-end', async () => {
    const clockAt = Date.UTC(2026, 11, 24, 12, 0, 0);
    const store = createMemoryStore({ tenants: [makeTenant({ limits: { sandboxMinutes: 10 } })] });
    const p = await startPlane({ store, now: () => clockAt });
    try {
      const jobsHandler = makeAppJobsHandler(p.client, () => clockAt);
      // Submit and execute jobs until 6 CPU minutes are consumed.
      for (let i = 0; i < 2; i += 1) {
        const sub = await callAppJobs(jobsHandler, { kind: 'report-export', estMinutes: 3, requestId: `req_${i}` }, { nowMs: clockAt });
        expect(sub.status).toBe(202);
        const worker = createJobWorker({
          store,
          handlers: { 'report-export': async () => ({ ok: true, usage: { activeCpuDurationMs: 3 * 60_000 } }) },
          meterJob: createComputeMeter({ store }),
          now: () => clockAt,
        });
        await worker.runOnce();
      }
      expect(await store.getComputeUsage('ten_cu', periodOf(clockAt))).toBe(6);

      // Context reflects remaining minutes (10 - 6 = 4).
      const ctxRes = await p.client.getRuntimeContext('cu.maghz.test');
      expect(ctxRes.data.usage.sandbox).toMatchObject({ usedMinutes: 6, limitMinutes: 10, remainingMinutes: 4, period: '2026-12' });

      // Requesting 6 more minutes fits the per-job cap (6 ≤ 10) but exceeds remaining monthly quota (6+6 > 10).
      const rejected = await callAppJobs(jobsHandler, { kind: 'report-export', estMinutes: 6, requestId: 'req_over' }, { nowMs: clockAt });
      expect(rejected.status).toBe(403);
      expect(rejected.body.code).toBe('plan-limit-reached');
      expect(rejected.body.current).toBe(12);
      expect(rejected.body.max).toBe(10);
      expect(rejected.body.error).toMatch(/sandbox minutes quota exceeded/);

      // A smaller job that fits (4 min) still succeeds and is idempotent on requestId.
      const fits = await callAppJobs(jobsHandler, { kind: 'report-export', estMinutes: 4, requestId: 'req_fits' }, { nowMs: clockAt });
      expect(fits.status).toBe(202);
    } finally {
      await p.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL store — real database
// ─────────────────────────────────────────────────────────────────────────────

const dbConfig = resolveDbConfig();
const dbAvailable = await probe(dbConfig);
const describeDb = dbAvailable ? describe : describe.skip;

describeDb('computeUsage — PostgreSQL store', () => {
  const dbName = `maghz_cu_${Date.now()}_${randomBytes(3).toString('hex')}`;
  let pool = null;
  let store = null;
  const planes = [];

  beforeAll(async () => {
    const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    await admin.end();

    const auth = dbConfig.password
      ? `${encodeURIComponent(dbConfig.user)}:${encodeURIComponent(dbConfig.password)}`
      : encodeURIComponent(dbConfig.user);
    pool = new Pool({ connectionString: `postgres://${auth}@${dbConfig.host}:${dbConfig.port}/${dbName}`, max: 8 });
    await ensureControlPlaneSchema(pool);
    store = createPgStore({ pool });
  });

  afterAll(async () => {
    for (const p of planes) await p.close();
    if (pool) await pool.end();
    const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
    try {
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } catch {
      try { await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`); } catch { /* ignore */ }
    } finally {
      try { await admin.end(); } catch { /* ignore */ }
    }
  });

  it('persists metered compute across store instances and dedupes concurrent metering', async () => {
    const store2 = createPgStore({ pool });
    await store.registerTenant(makeTenant({ id: 'ten_cu_pg', slug: 'cu_pg' }));

    // Two "instances" meter the same finished job concurrently → counted once.
    await Promise.all([
      createComputeMeter({ store })({ id: 'job_pg_1', tenantId: 'ten_cu_pg', startedAt: 0, estMinutes: 3 }, { result: { usage: { activeCpuDurationMs: 120_000 } }, finishedAt: Date.UTC(2026, 11, 20) }),
      createComputeMeter({ store: store2 })({ id: 'job_pg_1', tenantId: 'ten_cu_pg', startedAt: 0, estMinutes: 3 }, { result: { usage: { activeCpuDurationMs: 120_000 } }, finishedAt: Date.UTC(2026, 11, 20) }),
    ]);
    expect(await store.getComputeUsage('ten_cu_pg', '2026-12')).toBe(2);
    expect(await store2.getComputeUsage('ten_cu_pg', '2026-12')).toBe(2); // visible via a second store instance
    expect(await store.getComputeUsage('ten_cu_pg', '2027-01')).toBe(0);
  });

  it('enforces the monthly quota on a PG-backed plane using persisted compute usage', async () => {
    const clockAt = Date.UTC(2026, 11, 20, 12, 0, 0);
    const p = await startPlane({ store, now: () => clockAt });
    planes.push(p);
    // Already 28 of 30 minutes used (from the metered events below + 26 more).
    await store.recordUsage([
      { idempotencyKey: 'seed-1', tenantId: 'ten_cu_pg', kind: SANDBOX_USAGE_KIND, qty: 26, at: new Date(clockAt).toISOString(), period: '2026-12' },
    ]);
    expect(await store.getComputeUsage('ten_cu_pg', '2026-12')).toBe(28);

    const over = await p.client.createJob({ tenantId: 'ten_cu_pg', kind: 'report-export', estMinutes: 3, requestId: 'pg_over' });
    expect(over.status).toBe(402);
    expect(over.data.usedMinutes).toBe(28);

    const fits = await p.client.createJob({ tenantId: 'ten_cu_pg', kind: 'report-export', estMinutes: 2, requestId: 'pg_fits' });
    expect(fits.status).toBe(202);
  });
});
