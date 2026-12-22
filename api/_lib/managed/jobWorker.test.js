/**
 * Job worker — executes `/internal/jobs` entries (queued → running → completed
 * | failed). Covered against both stores:
 *
 *   - memory store: lifecycle, missing handler, thrown error, timeout,
 *     polling loop start/stop, and the HTTP contract through platformClient.
 *   - PostgreSQL store (real local database, temp DB created/dropped, skipped
 *     when unavailable): atomic claims across store instances (no double
 *     processing), `FOR UPDATE SKIP LOCKED` skipping a locked row, results
 *     persisted across control-plane instances, completion guard.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createMemoryStore, createPgStore, ensureControlPlaneSchema } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createJobWorker, createDemoHandlers } from '../../../docs_dev/vercel-platform/control-plane/worker.mjs';
import { createPlatformClient } from './platformClient.js';

const { Client, Pool } = pg;

const SERVICE_TOKEN = 'worker-service-token-0123456789';
const SIGNING_SECRET = 'worker-signing-secret-0123456789';
const BASE_DOMAIN = 'maghz.test';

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

function makeTenant(overrides = {}) {
  return {
    id: 'ten_w_mem',
    slug: 'mem',
    name: 'Memory Co',
    status: 'active',
    dbUrl: 'postgres://tenant:secret@db.internal:5432/ten_w_mem',
    domains: [],
    plan: { id: 'pro', name: 'Pro' },
    features: { ai: true, sandboxJobs: true },
    limits: { users: 10, sandboxMinutes: 30 },
    ai: { models: ['m'] },
    wallet: { allowanceUsd: 1, usedUsd: 0 },
    ...overrides,
  };
}

function makeJob(id, overrides = {}) {
  return {
    id,
    tenantId: 'ten_w_mem',
    userId: 'u1',
    companyId: 'c1',
    kind: 'excel-import',
    estMinutes: 2,
    status: 'queued',
    createdAt: 1000,
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    ...overrides,
  };
}

async function startPlane({ store = null, tenants = [] } = {}) {
  const plane = createControlPlane({
    store,
    tenants,
    serviceToken: SERVICE_TOKEN,
    signingSecret: SIGNING_SECRET,
    baseDomain: BASE_DOMAIN,
  });
  const server = http.createServer((req, res) => {
    plane.handle(req, res).catch((err) => {
      console.error('[worker-test] plane error:', err);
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
  });
  return { plane, server, client, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function waitFor(fn, { timeoutMs = 2000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory store + HTTP contract
// ─────────────────────────────────────────────────────────────────────────────

describe('job worker — memory store', () => {
  it('requires a store with claimNextJob/completeJob', () => {
    expect(() => createJobWorker({})).toThrow(/claimNextJob\/completeJob/);
    expect(() => createJobWorker({ store: { getJob: () => null } })).toThrow(/claimNextJob\/completeJob/);
  });

  it('drains queued jobs FIFO, passes payloads to handlers and records results', async () => {
    let clock = 10_000;
    const store = createMemoryStore({ tenants: [makeTenant()] });
    store.createJob({ requestId: 'q1', job: makeJob('job_1', { createdAt: 1000 }), payload: { rows: 12 } });
    store.createJob({ requestId: 'q2', job: makeJob('job_2', { createdAt: 2000, kind: 'report-export' }), payload: { format: 'xlsx' } });
    const seen = [];
    const worker = createJobWorker({
      store,
      now: () => (clock += 100),
      handlers: {
        'excel-import': async (job) => { seen.push(job.id); return { rows: job.payload.rows }; },
        'report-export': async (job) => { seen.push(job.id); return { format: job.payload.format }; },
      },
    });

    expect(await worker.runOnce()).toMatchObject({ id: 'job_1', status: 'completed', result: { rows: 12 }, startedAt: 10_100, finishedAt: 10_200 });
    const second = await worker.runOnce();
    expect(second).toMatchObject({ id: 'job_2', status: 'completed', result: { format: 'xlsx' } });
    expect(seen).toEqual(['job_1', 'job_2']);
    expect(await worker.runOnce()).toBeNull();
    expect(await worker.drain()).toEqual([]);
    expect(store.getJob('job_1', 'ten_w_mem')).toMatchObject({ status: 'completed', result: { rows: 12 }, error: null });
    expect(worker.inspect().stats).toMatchObject({ claimed: 2, completed: 2, failed: 0 });
    expect(worker.isTerminal('completed')).toBe(true);
    expect(worker.isTerminal('running')).toBe(false);
  });

  it('marks jobs failed on missing handler, thrown error, or timeout — and keeps going', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    store.createJob({ requestId: 'f1', job: makeJob('job_no_handler', { kind: 'unknown-kind' }) });
    store.createJob({ requestId: 'f2', job: makeJob('job_throws', { kind: 'boom' }) });
    store.createJob({ requestId: 'f3', job: makeJob('job_slow', { kind: 'slow' }) });
    store.createJob({ requestId: 'f4', job: makeJob('job_ok', { kind: 'ok' }) });
    const events = [];
    const worker = createJobWorker({
      store,
      timeoutMs: 30,
      handlers: {
        boom: async () => { throw new Error('handler exploded'); },
        slow: () => new Promise(() => {}),
        ok: async () => ({ done: true }),
      },
      onEvent: (event) => events.push(event.type),
    });

    const processed = await worker.drain();
    expect(processed.map((j) => [j.id, j.status])).toEqual([
      ['job_no_handler', 'failed'],
      ['job_throws', 'failed'],
      ['job_slow', 'failed'],
      ['job_ok', 'completed'],
    ]);
    expect(processed[0].error).toMatch(/no handler for job kind: unknown-kind/);
    expect(processed[1].error).toBe('handler exploded');
    expect(processed[2].error).toMatch(/timed out after 30ms/);
    expect(processed[3].result).toEqual({ done: true });
    expect(processed[1].finishedAt).toEqual(expect.any(Number));
    expect(processed[1].error).not.toBeNull();
    expect(events.filter((e) => e === 'job-failed')).toHaveLength(3);
    expect(worker.inspect().stats).toMatchObject({ claimed: 4, completed: 1, failed: 3 });

    // completeJob guard: only running jobs can be finished, and the status must be valid.
    expect(store.completeJob('job_ok', { status: 'failed' })).toBeNull();
    store.createJob({ requestId: 'g1', job: makeJob('job_guard') });
    const claimed = store.claimNextJob({ now: 5 });
    expect(claimed).toMatchObject({ id: 'job_guard', status: 'running', startedAt: 5 });
    expect(() => store.completeJob('job_guard', { status: 'weird' })).toThrow(/invalid job status/);
  });

  it('executes jobs submitted over the HTTP contract and exposes the result', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    const plane = await startPlane({ store });
    const submitted = await plane.client.createJob({
      tenantId: 'ten_w_mem', userId: 'u1', companyId: 'c1', kind: 'report-export',
      estMinutes: 3, payload: { format: 'xlsx', report: 'vat' }, requestId: 'http-job-1',
    });
    expect(submitted.status).toBe(202);
    expect(submitted.data.status).toBe('queued');
    expect((await plane.client.getJob({ jobId: submitted.data.jobId, tenantId: 'ten_w_mem' })).data.job.status).toBe('queued');

    const claimedEvents = [];
    const worker = createJobWorker({
      store,
      handlers: createDemoHandlers({ now: () => 42 }),
      onEvent: (event) => { if (event.type === 'job-claimed') claimedEvents.push(event.job); },
    });
    const done = await worker.runOnce();
    expect(done).toMatchObject({
      id: submitted.data.jobId,
      status: 'completed',
      result: { simulated: true, kind: 'report-export', format: 'xlsx', at: 42 },
    });
    expect(claimedEvents[0].payload).toEqual({ format: 'xlsx', report: 'vat' });

    const fetched = await plane.client.getJob({ jobId: submitted.data.jobId, tenantId: 'ten_w_mem' });
    expect(fetched.status).toBe(200);
    expect(fetched.data.job).toMatchObject({
      status: 'completed',
      result: { simulated: true, kind: 'report-export', format: 'xlsx', at: 42 },
      error: null,
    });
    expect(await worker.runOnce()).toBeNull();
    await plane.close();
  });

  it('polls with start() until stop() and leaves queued work untouched afterwards', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    const handled = [];
    const worker = createJobWorker({
      store,
      pollMs: 5,
      concurrency: 2,
      handlers: { 'excel-import': async (job) => { handled.push(job.id); return { ok: true }; } },
    });
    worker.start();
    expect(worker.isRunning()).toBe(true);
    worker.start(); // idempotent while running

    store.createJob({ requestId: 'loop-1', job: makeJob('job_loop_1') });
    store.createJob({ requestId: 'loop-2', job: makeJob('job_loop_2') });
    await waitFor(() => store.getJob('job_loop_1', 'ten_w_mem').status === 'completed'
      && store.getJob('job_loop_2', 'ten_w_mem').status === 'completed');

    await worker.stop();
    expect(worker.isRunning()).toBe(false);
    expect(handled.sort()).toEqual(['job_loop_1', 'job_loop_2']);

    store.createJob({ requestId: 'loop-3', job: makeJob('job_loop_3') });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.getJob('job_loop_3', 'ten_w_mem').status).toBe('queued');
    expect(await worker.drain()).toHaveLength(1); // manual drain still works after stop
    expect(store.getJob('job_loop_3', 'ten_w_mem').status).toBe('completed');
  });

  it('never lets an event listener break the worker', async () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    store.createJob({ requestId: 'ev-1', job: makeJob('job_ev_1') });
    const worker = createJobWorker({
      store,
      handlers: { 'excel-import': async () => ({ ok: true }) },
      onEvent: () => { throw new Error('listener bug'); },
    });
    await expect(worker.runOnce()).resolves.toMatchObject({ id: 'job_ev_1', status: 'completed' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL store — real database
// ─────────────────────────────────────────────────────────────────────────────

const dbConfig = resolveDbConfig();
const dbAvailable = await probe(dbConfig);
const describeDb = dbAvailable ? describe : describe.skip;

describeDb('job worker — PostgreSQL integration (real PostgreSQL)', () => {
  const dbName = `maghz_wk_${Date.now()}_${randomBytes(3).toString('hex')}`;
  let pool;
  const planes = [];

  async function openPlane() {
    const p = await startPlane({ store: createPgStore({ pool }) });
    planes.push(p);
    return p;
  }

  beforeAll(async () => {
    const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    await admin.end();

    const encodedUser = encodeURIComponent(dbConfig.user);
    const encodedPass = encodeURIComponent(dbConfig.password);
    const auth = dbConfig.password ? `${encodedUser}:${encodedPass}` : encodedUser;
    const dbUrl = `postgres://${auth}@${dbConfig.host}:${dbConfig.port}/${dbName}`;
    pool = new Pool({ connectionString: dbUrl, max: 10 });
    await ensureControlPlaneSchema(pool);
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

  it('claims jobs atomically across workers — every job is processed exactly once', async () => {
    const plane = await openPlane();
    await plane.plane.registerTenant(makeTenant({ id: 'ten_pg_worker', slug: 'worker', domains: [] }));

    const jobIds = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await plane.client.createJob({
        tenantId: 'ten_pg_worker', userId: 'u1', companyId: 'c1', kind: 'ai-batch',
        estMinutes: 1, payload: { items: [1, 2, 3], seq: i }, requestId: `batch-${i}`,
      });
      expect(res.status).toBe(202);
      jobIds.push(res.data.jobId);
    }

    const seen = [];
    const makeWorker = (name) => createJobWorker({
      store: createPgStore({ pool }),
      handlers: {
        'ai-batch': async (job) => {
          seen.push(job.id);
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { handledBy: name, seq: job.payload.seq, items: job.payload.items.length };
        },
      },
    });
    const [first, second] = await Promise.all([makeWorker('w1').drain(), makeWorker('w2').drain()]);
    expect(first.length + second.length).toBe(6);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    expect(seen.slice().sort()).toEqual(jobIds.slice().sort());

    const state = await plane.plane.inspect();
    for (const id of jobIds) {
      expect(state.jobs[id]).toMatchObject({ status: 'completed', error: null });
      expect(state.jobs[id].result.items).toBe(3);
      expect(['w1', 'w2']).toContain(state.jobs[id].result.handledBy);
      expect(typeof state.jobs[id].startedAt).toBe('number');
      expect(typeof state.jobs[id].finishedAt).toBe('number');
      expect(state.jobs[id].finishedAt).toBeGreaterThanOrEqual(state.jobs[id].startedAt);
    }
    expect(await makeWorker('w3').drain()).toEqual([]);
  });

  it('claimNextJob skips rows locked by another transaction (FOR UPDATE SKIP LOCKED)', async () => {
    const plane = await openPlane();
    await plane.plane.registerTenant(makeTenant({ id: 'ten_pg_lock', slug: 'lock', domains: [] }));
    const store = createPgStore({ pool });
    const base = Date.now();
    await store.createJob({ requestId: 'lock-a', job: makeJob('job_lock_a', { tenantId: 'ten_pg_lock', createdAt: base - 2000 }), payload: { n: 'a' } });
    await store.createJob({ requestId: 'lock-b', job: makeJob('job_lock_b', { tenantId: 'ten_pg_lock', createdAt: base - 1000 }), payload: { n: 'b' } });

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query("SELECT id FROM cp_jobs WHERE id = 'job_lock_a' FOR UPDATE");
      const claimedWhileLocked = await store.claimNextJob({ now: base });
      expect(claimedWhileLocked).toMatchObject({ id: 'job_lock_b', payload: { n: 'b' } });
      await blocker.query('ROLLBACK');
    } finally {
      blocker.release();
    }

    const claimedAfter = await store.claimNextJob({ now: base + 1 });
    expect(claimedAfter).toMatchObject({ id: 'job_lock_a', payload: { n: 'a' } });
    expect(await store.claimNextJob({ now: base + 2 })).toBeNull();
  });

  it('persists outcomes across control-plane instances and rejects double completion', async () => {
    const planeA = await openPlane();
    await planeA.plane.registerTenant(makeTenant({ id: 'ten_pg_w2', slug: 'worker2', domains: [] }));

    const submitted = await planeA.client.createJob({
      tenantId: 'ten_pg_w2', userId: 'u1', companyId: 'c1', kind: 'excel-import',
      estMinutes: 2, payload: { rows: 12, file: 'stock.xlsx' }, requestId: 'w2-1',
    });
    const jobId = submitted.data.jobId;
    const storeA = createPgStore({ pool });
    const workerA = createJobWorker({
      store: storeA,
      handlers: { 'excel-import': async (job) => ({ rows: job.payload.rows, file: job.payload.file }) },
    });
    const done = await workerA.drain();
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ id: jobId, status: 'completed', result: { rows: 12, file: 'stock.xlsx' } });
    await planeA.close();

    const planeB = await openPlane();
    const fetched = await planeB.client.getJob({ jobId, tenantId: 'ten_pg_w2' });
    expect(fetched.status).toBe(200);
    expect(fetched.data.job).toMatchObject({ id: jobId, status: 'completed', result: { rows: 12, file: 'stock.xlsx' }, error: null });
    expect(typeof fetched.data.job.startedAt).toBe('number');
    expect(typeof fetched.data.job.finishedAt).toBe('number');
    expect(await storeA.completeJob(jobId, { status: 'failed', error: 'late' })).toBeNull();

    // A worker without a matching handler fails the job with a clear error.
    const second = await planeB.client.createJob({
      tenantId: 'ten_pg_w2', userId: 'u1', companyId: 'c1', kind: 'report-export',
      estMinutes: 1, payload: null, requestId: 'w2-2',
    });
    const workerB = createJobWorker({ store: createPgStore({ pool }), handlers: {} });
    const failed = await workerB.drain();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ id: second.data.jobId, status: 'failed', error: 'no handler for job kind: report-export' });
    const failedState = await planeB.client.getJob({ jobId: second.data.jobId, tenantId: 'ten_pg_w2' });
    expect(failedState.data.job).toMatchObject({ status: 'failed', error: 'no handler for job kind: report-export', result: null });

    // A job queued before a "restart" is picked up by a fresh worker.
    const queued = await planeB.client.createJob({
      tenantId: 'ten_pg_w2', userId: 'u1', companyId: 'c1', kind: 'excel-import',
      estMinutes: 1, payload: { rows: 5 }, requestId: 'w2-3',
    });
    const workerC = createJobWorker({
      store: createPgStore({ pool }),
      handlers: { 'excel-import': vi.fn(async (job) => ({ rows: job.payload.rows })) },
    });
    expect(await workerC.runOnce()).toMatchObject({ id: queued.data.jobId, status: 'completed', result: { rows: 5 } });
    expect((await planeB.client.getJob({ jobId: queued.data.jobId, tenantId: 'ten_pg_w2' })).data.job.status).toBe('completed');
  });
});
