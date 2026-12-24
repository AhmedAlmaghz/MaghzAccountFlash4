/**
 * Control-plane state stores — memory parity + real PostgreSQL integration.
 *
 * The control plane's business logic is shared; only the store changes:
 *   - createMemoryStore: synchronous, in-process (contract tests, demo).
 *   - createPgStore: PostgreSQL (pg Pool), transactional — wallet holds use
 *     SELECT … FOR UPDATE and idempotency relies on unique constraints, so
 *     state survives restarts and concurrent requests are safe across
 *     processes.
 *
 * The PostgreSQL suite creates a throwaway database on the local server and
 * SKIPS itself when no PostgreSQL is reachable (same connection settings as
 * relay.integration.test.js: DB_HOST/DB_PORT/DB_USER/DB_PASSWORD from env or
 * .env.local).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import {
  createMemoryStore,
  createPgStore,
  ensureControlPlaneSchema,
} from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createProvisioner } from '../../../docs_dev/vercel-platform/control-plane/provisioner.mjs';
import { createPlatformClient } from './platformClient.js';

const { Client, Pool } = pg;

const SERVICE_TOKEN = 'store-service-token-0123456789';
const SIGNING_SECRET = 'store-signing-secret-0123456789';
const BASE_DOMAIN = 'maghz.test';
const PRICES = { m: 1, 'openai/gpt-4o-mini': 0.001 };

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
    id: 'ten_pg_acme',
    slug: 'acme',
    name: 'Acme Trading',
    status: 'active',
    dbUrl: 'postgres://tenant:secret@db.internal:5432/ten_pg_acme',
    domains: ['erp.acme.example'],
    plan: { id: 'pro', name: 'Pro' },
    features: { ai: true, jev: true, handoffSso: true, sandboxJobs: true },
    limits: { users: 10, companies: 2, maxTokensPerRequest: 4096, sandboxMinutes: 30 },
    ai: { models: ['m', 'openai/gpt-4o-mini'], defaultModel: 'm' },
    wallet: { allowanceUsd: 1, usedUsd: 0, periodEnd: '2030-02-01T00:00:00.000Z' },
    ...overrides,
  };
}

async function startPlane({ store = null, tenants = [], now = () => Date.now() } = {}) {
  const plane = createControlPlane({
    store,
    tenants,
    serviceToken: SERVICE_TOKEN,
    signingSecret: SIGNING_SECRET,
    baseDomain: BASE_DOMAIN,
    now,
    prices: PRICES,
  });
  const server = http.createServer((req, res) => {
    plane.handle(req, res).catch((err) => {
      console.error('[store-test] plane error:', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
      }
      res.end(JSON.stringify({ ok: false, error: 'internal' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const client = createPlatformClient({
    env: {
      APP_MODE: 'managed',
      PLATFORM_URL: baseUrl,
      PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
      MANAGED_BASE_DOMAIN: BASE_DOMAIN,
      NODE_ENV: 'test',
    },
    now,
  });
  return { plane, server, baseUrl, client, close: () => new Promise((resolve) => server.close(resolve)) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory store — direct unit coverage (the HTTP contract lives elsewhere)
// ─────────────────────────────────────────────────────────────────────────────

describe('memory store', () => {
  it('indexes tenants by id, slug and domain and keeps indexes on update', () => {
    const store = createMemoryStore({ tenants: [makeTenant()] });
    expect(store.getTenant('ten_pg_acme').slug).toBe('acme');
    expect(store.findTenantBySlug('ACME').id).toBe('ten_pg_acme');
    expect(store.findTenantByDomain('erp.acme.example').id).toBe('ten_pg_acme');
    expect(store.findTenantBySlug('nope')).toBeNull();

    expect(() => store.registerTenant(makeTenant())).toThrow(/tenant already exists/);
    expect(() => store.registerTenant(makeTenant({ id: 'ten_dup', domains: [] }))).toThrow(/slug already exists/);

    store.updateTenant('ten_pg_acme', { slug: 'acme2', domains: ['new.acme.example'] });
    expect(store.findTenantBySlug('acme')).toBeNull();
    expect(store.findTenantBySlug('acme2').id).toBe('ten_pg_acme');
    expect(store.findTenantByDomain('erp.acme.example')).toBeNull();
    expect(store.findTenantByDomain('new.acme.example').id).toBe('ten_pg_acme');
    expect(() => store.updateTenant('ten_pg_acme', { slug: 'acme2' })).not.toThrow();
  });

  it('holds and settles wallet credit with idempotency', () => {
    const store = createMemoryStore({ tenants: [makeTenant({ id: 'ten_w', slug: 'w', domains: [] })] });
    const first = store.authorizeHold({ requestId: 'r1', reservationId: 'res_1', tenantId: 'ten_w', amountUsd: 0.4 });
    expect(first).toEqual({ outcome: 'held', reservationId: 'res_1', remainingUsd: 0.6 });
    expect(store.authorizeHold({ requestId: 'r1', reservationId: 'res_other', tenantId: 'ten_w', amountUsd: 0.4 }))
      .toEqual({ outcome: 'existing', reservationId: 'res_1' });
    expect(store.findReservation('r1')).toMatchObject({ reservationId: 'res_1', status: 'held' });
    expect(store.authorizeHold({ requestId: 'r2', reservationId: 'res_2', tenantId: 'ten_w', amountUsd: 0.9 }))
      .toEqual({ outcome: 'insufficient', remainingUsd: 0.6 });

    expect(store.settleReservation({ requestId: 'r1', failed: false, chargedUsd: 0.2 }))
      .toEqual({ outcome: 'settled', result: { ok: true, remainingUsd: 0.8, chargedUsd: 0.2 } });
    expect(store.settleReservation({ requestId: 'r1', failed: false, chargedUsd: 0.9 }))
      .toEqual({ outcome: 'existing', result: { ok: true, remainingUsd: 0.8, chargedUsd: 0.2 } });
    expect(store.settleReservation({ requestId: 'missing', failed: true, chargedUsd: 0 })).toEqual({ outcome: 'unknown' });
    expect(store.getWallet('ten_w')).toEqual({ allowanceUsd: 1, usedUsd: 0.2, reservedUsd: 0, periodEnd: '2030-02-01T00:00:00.000Z' });
  });

  it('dedupes usage, consumes nonces once per existing tenant, and dedupes jobs', () => {
    const store = createMemoryStore({ tenants: [makeTenant({ id: 'ten_j', slug: 'j', domains: [] })] });
    expect(store.recordUsage([{ idempotencyKey: 'k1' }, { idempotencyKey: 'k1' }, { idempotencyKey: 'k2' }, {}])).toBe(3);
    expect(store.recordUsage([{ idempotencyKey: 'k1' }, { idempotencyKey: 'k3' }])).toBe(1);
    expect(store.inspect().usageEvents).toBe(4);

    expect(store.consumeHandoffNonce('n1', 'ten_missing')).toBe(false);
    expect(store.consumeHandoffNonce('n1', 'ten_j')).toBe(true);
    expect(store.consumeHandoffNonce('n1', 'ten_j')).toBe(false);

    const job = { id: 'job_1', tenantId: 'ten_j', userId: null, companyId: null, kind: 'ai-batch', estMinutes: 2, status: 'queued', createdAt: 1, startedAt: null, finishedAt: null, result: null, error: null };
    expect(store.createJob({ requestId: 'jq1', job }).job).toBe(job);
    expect(store.createJob({ requestId: 'jq1', job: { ...job, id: 'job_2' } }).existing.id).toBe('job_1');
    expect(store.getJob('job_1', 'ten_j').id).toBe('job_1');
    expect(store.getJob('job_1', 'ten_other')).toBeNull();
    expect(store.getJob('job_1', '')).not.toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL store — real database
// ─────────────────────────────────────────────────────────────────────────────

const dbConfig = resolveDbConfig();
const dbAvailable = await probe(dbConfig);
const describeDb = dbAvailable ? describe : describe.skip;

describeDb('PostgreSQL store — integration (real PostgreSQL)', () => {
  const dbName = `maghz_cp_${Date.now()}_${randomBytes(3).toString('hex')}`;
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
    await ensureControlPlaneSchema(pool); // idempotent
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

  it('persists tenants, indexes and plan updates across control-plane instances', async () => {
    const first = await openPlane();
    await first.plane.registerTenant(makeTenant());
    await first.plane.registerTenant(makeTenant({
      id: 'ten_pg_beta', slug: 'beta', name: 'Beta Co', domains: ['beta.example'],
      wallet: { allowanceUsd: 2, usedUsd: 0 },
    }));
    await expect(first.plane.registerTenant(makeTenant())).rejects.toThrow(/tenant already exists/);
    await expect(first.plane.registerTenant(makeTenant({ id: 'ten_other' }))).rejects.toThrow(/slug already exists/);
    await first.close();

    const second = await openPlane();
    const ctx = await second.client.getRuntimeContext('acme.maghz.test');
    expect(ctx.status).toBe(200);
    expect(ctx.data.tenant).toMatchObject({ id: 'ten_pg_acme', slug: 'acme', status: 'active', readOnly: false });
    expect(ctx.data.dbUrl).toBe('postgres://tenant:secret@db.internal:5432/ten_pg_acme');
    expect(ctx.data.usage).toMatchObject({ aiUsedUsd: 0, aiAllowanceUsd: 1, periodEnd: '2030-02-01T00:00:00.000Z' });
    expect(ctx.data.usage.sandbox).toMatchObject({ usedMinutes: 0, limitMinutes: 30, remainingMinutes: 30 });

    expect((await second.client.getRuntimeContext('ERP.ACME.EXAMPLE:443')).data.tenant.id).toBe('ten_pg_acme');
    expect((await second.client.getRuntimeContext('beta.maghz.test')).data.tenant.id).toBe('ten_pg_beta');
    expect((await second.client.getRuntimeContext('nope.maghz.test')).status).toBe(404);

    await second.plane.updateTenant('ten_pg_beta', { status: 'suspended', domains: ['new.beta.example'] });
    expect((await second.client.getRuntimeContext('beta.example')).status).toBe(404);
    const moved = await second.client.getRuntimeContext('new.beta.example');
    expect(moved.status).toBe(200);
    expect(moved.data.tenant).toMatchObject({ id: 'ten_pg_beta', status: 'suspended', readOnly: true });
    expect((await second.client.getRuntimeContext('beta.maghz.test')).data.tenant.readOnly).toBe(true);

    await second.plane.updateTenant('ten_pg_beta', { status: 'active', slug: 'beta2' });
    expect((await second.client.getRuntimeContext('beta.maghz.test')).status).toBe(404);
    expect((await second.client.getRuntimeContext('beta2.maghz.test')).data.tenant.id).toBe('ten_pg_beta');
    expect(await second.plane.updateTenant('ten_missing', { status: 'active' })).toBeNull();
  });

  it('authorizes, commits once, releases on failure, and survives a restart', async () => {
    const first = await openPlane();
    await first.plane.registerTenant(makeTenant({
      id: 'ten_pg_wallet', slug: 'wallet', domains: [],
      ai: { models: ['m'] },
      wallet: { allowanceUsd: 1, usedUsd: 0, periodEnd: null },
    }));

    const auth = await first.client.aiAuthorize({
      tenantId: 'ten_pg_wallet', userId: 'u1', companyId: null, model: 'm', estTokens: 400, requestId: 'req-1',
    });
    expect(auth.status).toBe(200);
    expect(auth.data).toMatchObject({ allowed: true, remainingUsd: 0.6 });
    expect(auth.data.reservationId).toMatch(/^res_/);

    const retry = await first.client.aiAuthorize({
      tenantId: 'ten_pg_wallet', userId: 'u1', companyId: null, model: 'm', estTokens: 400, requestId: 'req-1',
    });
    expect(retry.data.reservationId).toBe(auth.data.reservationId);
    expect((await first.plane.inspect()).wallets.ten_pg_wallet.reservedUsd).toBeCloseTo(0.4, 6);
    await first.close();

    // New pool-level store instance: everything is read back from PostgreSQL.
    const second = await openPlane();
    const commit = await second.client.aiCommit({
      reservationId: auth.data.reservationId, requestId: 'req-1', tenantId: 'ten_pg_wallet',
      failed: false, usage: { promptTokens: 100, completionTokens: 100 }, model: 'm',
    });
    expect(commit.status).toBe(200);
    expect(commit.data).toEqual({ ok: true, remainingUsd: 0.8, chargedUsd: 0.2 });

    const again = await second.client.aiCommit({
      reservationId: auth.data.reservationId, requestId: 'req-1', tenantId: 'ten_pg_wallet',
      failed: false, usage: { promptTokens: 500, completionTokens: 500 }, model: 'm',
    });
    expect(again.data).toEqual({ ok: true, remainingUsd: 0.8, chargedUsd: 0.2 });
    const state = await second.plane.inspect();
    expect(state.wallets.ten_pg_wallet.usedUsd).toBeCloseTo(0.2, 6);
    expect(state.wallets.ten_pg_wallet.reservedUsd).toBe(0);
    expect(state.reservations['req-1'].status).toBe('committed');
    expect((await second.client.getRuntimeContext('wallet.maghz.test')).data.usage.aiUsedUsd).toBe(0.2);

    // Hold then release on failure.
    const secondHold = await second.client.aiAuthorize({
      tenantId: 'ten_pg_wallet', userId: 'u1', companyId: null, model: 'm', estTokens: 400, requestId: 'req-2',
    });
    expect(secondHold.data.remainingUsd).toBe(0.4);
    const released = await second.client.aiCommit({
      reservationId: secondHold.data.reservationId, requestId: 'req-2', tenantId: 'ten_pg_wallet',
      failed: true, usage: null, model: 'm',
    });
    expect(released.data).toEqual({ ok: true, remainingUsd: 0.8, chargedUsd: 0 });
    expect((await second.plane.inspect()).reservations['req-2'].status).toBe('released');

    // Over-budget hold → 402; model not in plan → 400; unknown reservation → 404.
    const tooMuch = await second.client.aiAuthorize({
      tenantId: 'ten_pg_wallet', userId: 'u1', companyId: null, model: 'm', estTokens: 5000, requestId: 'req-3',
    });
    expect(tooMuch.status).toBe(402);
    expect(tooMuch.data).toMatchObject({ allowed: false, remainingUsd: 0.8, reservationId: null });
    const badModel = await second.client.aiAuthorize({
      tenantId: 'ten_pg_wallet', userId: 'u1', companyId: null, model: 'other/model', estTokens: 10, requestId: 'req-4',
    });
    expect(badModel.status).toBe(400);
    const unknown = await second.client.aiCommit({
      reservationId: 'res_missing', requestId: 'req-missing', tenantId: 'ten_pg_wallet', failed: true, usage: null,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.data.error).toBe('unknown_reservation');
  });

  it('keeps wallet holds atomic under concurrent requests', async () => {
    const plane = await openPlane();
    await plane.plane.registerTenant(makeTenant({
      id: 'ten_pg_conc', slug: 'conc', domains: [],
      ai: { models: ['m'] },
      wallet: { allowanceUsd: 1, usedUsd: 0 },
    }));

    // 3 concurrent holds of 0.4 each against 1.0: exactly two fit.
    const results = await Promise.all(['c-1', 'c-2', 'c-3'].map((requestId) => plane.client.aiAuthorize({
      tenantId: 'ten_pg_conc', userId: 'u1', companyId: null, model: 'm', estTokens: 400, requestId,
    })));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 402]);
    expect((await plane.plane.inspect()).wallets.ten_pg_conc.reservedUsd).toBeCloseTo(0.8, 6);

    // Same requestId twice concurrently → one hold, same reservationId.
    const dup = await Promise.all(['same-1', 'same-1'].map((requestId) => plane.client.aiAuthorize({
      tenantId: 'ten_pg_conc', userId: 'u1', companyId: null, model: 'm', estTokens: 100, requestId,
    })));
    expect(dup.map((r) => r.status)).toEqual([200, 200]);
    expect(dup[0].data.reservationId).toBe(dup[1].data.reservationId);
    expect((await plane.plane.inspect()).wallets.ten_pg_conc.reservedUsd).toBeCloseTo(0.9, 6);
    const held = Object.values((await plane.plane.inspect()).reservations).filter((r) => r.status === 'held');
    expect(held).toHaveLength(3);
  });

  it('dedupes usage events across instances', async () => {
    const first = await openPlane();
    await first.plane.registerTenant(makeTenant({ id: 'ten_pg_usage', slug: 'usage', domains: [] }));
    const at = new Date().toISOString();
    const batch = [
      { tenantId: 'ten_pg_usage', kind: 'login', qty: 1, at, idempotencyKey: 'u-1' },
      { tenantId: 'ten_pg_usage', kind: 'login', qty: 1, at, idempotencyKey: 'u-2' },
      { tenantId: 'ten_pg_usage', kind: 'report', qty: 2, at },
    ];
    const firstRes = await first.client.reportUsage(batch);
    expect(firstRes.status).toBe(202);
    expect(firstRes.data).toEqual({ ok: true, accepted: 3 });

    const repeat = await first.client.reportUsage(batch);
    expect(repeat.data).toEqual({ ok: true, accepted: 1 }); // keyed events deduped, unkeyed accepted
    await first.close();

    const second = await openPlane();
    const afterRestart = await second.client.reportUsage([{ tenantId: 'ten_pg_usage', kind: 'login', qty: 1, at, idempotencyKey: 'u-1' }]);
    expect(afterRestart.data).toEqual({ ok: true, accepted: 0 });
    expect((await second.plane.inspect()).usageEvents).toBe(4);
  });

  it('consumes handoff tokens once across instances', async () => {
    const first = await openPlane();
    await first.plane.registerTenant(makeTenant({ id: 'ten_pg_sso', slug: 'sso', domains: [] }));
    const token = first.plane.createHandoffToken({ tenantId: 'ten_pg_sso', email: 'Owner@Sso.Test' });

    const verified = await first.client.verifyHandoff(token);
    expect(verified.status).toBe(200);
    expect(verified.data).toEqual({ valid: true, tenantId: 'ten_pg_sso', email: 'owner@sso.test' });
    expect((await first.client.verifyHandoff(token)).status).toBe(401);
    await first.close();

    const second = await openPlane();
    expect((await second.client.verifyHandoff(token)).status).toBe(401);

    const ghost = second.plane.createHandoffToken({ tenantId: 'ten_ghost', email: 'g@x.test' });
    expect((await second.client.verifyHandoff(ghost)).status).toBe(401);
  });

  it('persists jobs and keeps submission idempotent by requestId', async () => {
    const first = await openPlane();
    await first.plane.registerTenant(makeTenant({ id: 'ten_pg_jobs', slug: 'jobs', domains: [] }));

    const submitted = await first.client.createJob({
      tenantId: 'ten_pg_jobs', userId: 'u1', companyId: 'c1', kind: 'excel-import',
      estMinutes: 5, payload: { file: 'stock.xlsx' }, requestId: 'job-req-1',
    });
    expect(submitted.status).toBe(202);
    expect(submitted.data).toMatchObject({ ok: true, status: 'queued' });
    expect(submitted.data.jobId).toMatch(/^job_/);

    const retry = await first.client.createJob({
      tenantId: 'ten_pg_jobs', userId: 'u1', companyId: 'c1', kind: 'excel-import',
      estMinutes: 5, payload: { file: 'stock.xlsx' }, requestId: 'job-req-1',
    });
    expect(retry.data).toEqual(submitted.data);
    await first.close();

    const second = await openPlane();
    const fetched = await second.client.getJob({ jobId: submitted.data.jobId, tenantId: 'ten_pg_jobs' });
    expect(fetched.status).toBe(200);
    expect(fetched.data.job).toMatchObject({
      id: submitted.data.jobId,
      tenantId: 'ten_pg_jobs',
      userId: 'u1',
      companyId: 'c1',
      kind: 'excel-import',
      estMinutes: 5,
      status: 'queued',
      result: null,
      error: null,
    });
    expect(typeof fetched.data.job.createdAt).toBe('number');

    const wrongTenant = await second.client.getJob({ jobId: submitted.data.jobId, tenantId: 'ten_pg_acme' });
    expect(wrongTenant.status).toBe(404);
    expect(wrongTenant.data.error).toBe('unknown_job');

    const tooLong = await second.client.createJob({
      tenantId: 'ten_pg_jobs', userId: 'u1', companyId: 'c1', kind: 'ai-batch',
      estMinutes: 99, payload: null, requestId: 'job-req-2',
    });
    expect(tooLong.status).toBe(402);
    const badKind = await second.client.createJob({
      tenantId: 'ten_pg_jobs', userId: 'u1', companyId: 'c1', kind: 'Bad Kind!',
      estMinutes: 1, payload: null, requestId: 'job-req-3',
    });
    expect(badKind.status).toBe(400);
    expect(Object.keys((await second.plane.inspect()).jobs)).toEqual([submitted.data.jobId]);
  });

  it('provisioner drives the PostgreSQL store end-to-end (activate and failure)', async () => {
    const plane = await openPlane();
    const neon = {
      findProjectByName: vi.fn(async () => null),
      createProject: vi.fn(async ({ name }) => ({ id: 'proj_pg_1', name, databaseUrl: 'postgres://app:pw@ep-pg.neon.tech/tenant' })),
      deleteProject: vi.fn(async () => {}),
    };
    const migrate = vi.fn(async () => {});
    const provisioner = createProvisioner({
      plane: plane.plane,
      neon,
      migrate,
      baseDomain: BASE_DOMAIN,
      platformUrl: 'https://platform.maghz.test',
      serviceToken: SERVICE_TOKEN,
      relaySecret: 'relay-secret-0123456789abcdef',
    });

    const ok = await provisioner.provisionTenant({
      slug: 'pgbiz',
      companyName: 'PG Biz',
      adminEmail: 'owner@pgbiz.test',
      plan: {
        id: 'business', name: 'Business', dedicated: false, aiAllowanceUsd: 7,
        features: { ai: true, handoffSso: true, sandboxJobs: false },
        limits: { users: 5, companies: 1 },
        ai: { models: ['m'] },
      },
    });
    expect(ok.ok).toBe(true);
    expect(ok.tenant).toMatchObject({ slug: 'pgbiz', status: 'active' });
    await plane.close();

    const fresh = await openPlane();
    const resolved = await fresh.client.getRuntimeContext('pgbiz.maghz.test');
    expect(resolved.status).toBe(200);
    expect(resolved.data.tenant).toMatchObject({ id: ok.tenant.id, slug: 'pgbiz', status: 'active' });
    expect(resolved.data.dbUrl).toBe('postgres://app:pw@ep-pg.neon.tech/tenant');
    expect(resolved.data.usage.aiAllowanceUsd).toBe(7);
    expect(resolved.data.features).toEqual({ ai: true, handoffSso: true, sandboxJobs: false });

    // Failed provisioning keeps the tenant in `failed` (persisted), and a retry resumes it.
    neon.createProject.mockRejectedValueOnce(new Error('neon unavailable'));
    const failed = await provisioner.provisionTenant({ slug: 'pgfail', companyName: 'Fail Co', adminEmail: 'x@fail.test' });
    expect(failed.ok).toBe(false);
    expect(failed.tenant.status).toBe('failed');
    expect(await fresh.plane.findTenantBySlug('pgfail')).toMatchObject({ status: 'failed' });
    expect((await fresh.client.getRuntimeContext('pgfail.maghz.test')).data.tenant.status).toBe('failed');
    expect(neon.deleteProject).not.toHaveBeenCalled(); // nothing was created in the failed run

    const resumed = await provisioner.provisionTenant({ slug: 'pgfail', companyName: 'Fail Co', adminEmail: 'x@fail.test' });
    expect(resumed.ok).toBe(true);
    expect(await fresh.plane.findTenantBySlug('pgfail')).toMatchObject({ status: 'active' });
    expect(migrate).toHaveBeenCalledTimes(2);
  });
});
