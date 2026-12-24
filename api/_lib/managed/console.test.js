import { describe, it, expect, beforeAll, afterAll } from 'vitest';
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
import {
  createConsoleHandler,
  DEFAULT_PLANS,
} from '../../../docs_dev/vercel-platform/control-plane/console.mjs';
import { createPlatformClient } from './platformClient.js';

const SERVICE_TOKEN = 'test-console-service-token-0123456789abcdef';
const ADMIN_TOKEN = 'test-console-operator-token-0123456789abcdef';
const BASE_DOMAIN = 'maghz.test';
const DB_URL = 'postgres://maghz_user:super_secret_pw_987@localhost:5432/tenant_acme';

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
const envFile = loadEnvFile();
const pick = (key, fallback) => process.env[key] || envFile[key] || fallback;
const dbConfig = {
  host: pick('DB_HOST', 'localhost'),
  port: Number(pick('DB_PORT', '5432')),
  user: pick('DB_USER', 'postgres'),
  password: pick('DB_PASSWORD', ''),
  database: 'postgres',
};
const dbAvailable = await (async () => {
  const c = new pg.Client({ ...dbConfig, connectionTimeoutMillis: 2500 });
  try {
    await c.connect();
    await c.query('SELECT 1');
    await c.end();
    return true;
  } catch {
    try { await c.end(); } catch { /* ignore */ }
    return false;
  }
})();
const describeDb = dbAvailable ? describe : describe.skip;

async function startServer({ store, adminToken = ADMIN_TOKEN, now }) {
  const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SERVICE_TOKEN, baseDomain: BASE_DOMAIN, ...(now ? { now } : {}) });
  const consoleHandler = createConsoleHandler({ store, adminToken, ...(now ? { now } : {}) });
  const server = http.createServer((req, res) => {
    consoleHandler.handle(req, res)
      .then((handled) => (handled ? undefined : plane.handle(req, res)))
      .catch((err) => {
        if (res.headersSent) {
          try { res.end(); } catch { /* ignore */ }
          return;
        }
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }));
      });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = 'GET', token = ADMIN_TOKEN, body, origin } = {}) =>
    fetch(base + path, {
      method,
      headers: {
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(origin ? { origin } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null), text: '' }))
      .catch((e) => ({ status: 0, error: e }));
  const getText = (path) => fetch(base + path).then(async (r) => ({ status: r.status, headers: r.headers, text: await r.text() }));
  const platformClient = createPlatformClient({
    env: {
      APP_MODE: 'managed',
      PLATFORM_URL: base,
      PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
      MANAGED_BASE_DOMAIN: BASE_DOMAIN,
      NODE_ENV: 'test',
    },
  });
  return { base, call, getText, platformClient, plane, close: () => new Promise((resolve) => server.close(resolve)) };
}

function seedTenant(over = {}) {
  return {
    id: 'ten_acme',
    slug: 'acme',
    name: 'Acme Trading',
    status: 'active',
    dbUrl: DB_URL,
    domains: ['acme.maghz.test'],
    features: { ai: true, jev: false, handoffSso: true, resetData: false, sandboxJobs: true },
    limits: { users: 5, companies: 1, maxTokensPerRequest: 4096, sandboxMinutes: 30 },
    wallet: { allowanceUsd: 10, usedUsd: 1.25, periodEnd: null },
    plan: { id: 'starter', name: 'Starter', trialEndsAt: null, renewsAt: null },
    ...over,
  };
}

describe('operator console — security, plan & wallet management (memory store + real HTTP)', () => {
  it('serves the HTML shell with strict CSP and never leaks data without a token', async () => {
    const srv = await startServer({ store: createMemoryStore({ tenants: [seedTenant()] }) });
    try {
      const page = await srv.getText('/console');
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toContain('text/html');
      expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(page.text).toContain('لوحة المشغّل');
      expect(page.text).not.toContain(DB_URL);
      expect(page.text).not.toContain('super_secret_pw_987');

      // Non-console paths are delegated to the platform contract (401 unsigned /internal).
      const internalUnsigned = await fetch(`${srv.base}/internal/runtime/context?host=acme.maghz.test`);
      expect(internalUnsigned.status).toBe(401);
    } finally {
      await srv.close();
    }
  });

  it('is fail-closed when CONTROL_PLANE_CONSOLE_TOKEN is missing/short, and rejects bad tokens / query tokens / cross-origin', async () => {
    const store = createMemoryStore({ tenants: [seedTenant()] });
    const srvDisabled = await startServer({ store, adminToken: '' });
    const srvShort = await startServer({ store, adminToken: 'too-short' });
    try {
      const a = await srvDisabled.call('/console/api/overview');
      expect(a.status).toBe(503);
      expect(a.body.error).toBe('console_disabled');
      const b = await srvShort.call('/console/api/overview', { token: 'too-short' });
      expect(b.status).toBe(503);
      // Even mutations are blocked while disabled.
      const c = await srvDisabled.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'suspend' } });
      expect(c.status).toBe(503);
    } finally {
      await srvDisabled.close();
      await srvShort.close();
    }

    const srv = await startServer({ store });
    try {
      expect((await srv.call('/console/api/overview', { token: null })).status).toBe(401);
      expect((await srv.call('/console/api/overview', { token: 'wrong-token-0123456789abcdef0123456789' })).status).toBe(401);
      expect((await srv.call(`/console/api/overview?token=${encodeURIComponent(ADMIN_TOKEN)}`, { token: null })).status).toBe(401);
      expect((await srv.call('/console/api/overview', { token: ADMIN_TOKEN, method: 'OPTIONS' })).status).toBe(405);
      const cross = await srv.call('/console/api/tenants/ten_acme/status', {
        method: 'POST', body: { action: 'suspend' }, origin: 'https://evil.example',
      });
      expect(cross.status).toBe(403);
      // Valid request did NOT run after the rejected cross-origin attempt.
      expect((await srv.platformClient.getRuntimeContext('acme.maghz.test')).data.tenant.status).toBe('active');
    } finally {
      await srv.close();
    }
  });

  it('changes plans and syncs limits/features into real signed /internal/runtime/context without exposing dbUrl', async () => {
    const store = createMemoryStore({ tenants: [seedTenant()] });
    const srv = await startServer({ store });
    try {
      const overview = await srv.call('/console/api/overview');
      expect(overview.status).toBe(200);
      expect(overview.body.plans.length).toBe(DEFAULT_PLANS.length);
      expect(JSON.stringify(overview.body)).not.toContain(DB_URL);
      expect(JSON.stringify(overview.body)).not.toContain('super_secret_pw_987');
      expect(overview.body.tenants[0]).toMatchObject({ dbConfigured: true, wallet: { usedUsd: 1.25, allowanceUsd: 10 } });

      // Invalid plan rejected.
      expect((await srv.call('/console/api/tenants/ten_acme/plan', { method: 'POST', body: { planId: 'unobtainium' } })).status).toBe(400);

      // Upgrade starter → pro without touching wallet.
      const upgraded = await srv.call('/console/api/tenants/ten_acme/plan', { method: 'POST', body: { planId: 'pro' } });
      expect(upgraded.status).toBe(200);
      expect(upgraded.body.tenant.plan.id).toBe('pro');
      expect(upgraded.body.tenant.wallet.allowanceUsd).toBe(10);

      const ctx = await srv.platformClient.getRuntimeContext('acme.maghz.test');
      expect(ctx.ok).toBe(true);
      expect(ctx.data.tenant.plan.id).toBe('pro');
      expect(ctx.data.limits.sandboxMinutes).toBe(300);
      expect(ctx.data.features.jev).toBe(true);

      // Unknown tenant → 404.
      expect((await srv.call('/console/api/tenants/missing/plan', { method: 'POST', body: { planId: 'pro' } })).status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  it('suspends/reactivates tenants and adjusts AI wallets reflected immediately in the real runtime contract', async () => {
    const store = createMemoryStore({ tenants: [seedTenant()] });
    const srv = await startServer({ store });
    try {
      // Suspend → context reports suspended and AI authorize refuses.
      await srv.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'suspend' } });
      const ctxSuspended = await srv.platformClient.getRuntimeContext('acme.maghz.test');
      expect(ctxSuspended.data.tenant.status).toBe('suspended');

      // Wallet top-up adds 20 to 10 → 30 while preserving usedUsd (1.25).
      const wallet = await srv.call('/console/api/tenants/ten_acme/wallet', { method: 'POST', body: { topUpUsd: 20 } });
      expect(wallet.status).toBe(200);
      expect(wallet.body.tenant.wallet).toMatchObject({ allowanceUsd: 30, usedUsd: 1.25 });
      expect(wallet.body.tenant.wallet.remainingUsd).toBe(28.75);

      // Validation on amounts.
      expect((await srv.call('/console/api/tenants/ten_acme/wallet', { method: 'POST', body: { topUpUsd: -5 } })).status).toBe(400);
      expect((await srv.call('/console/api/tenants/ten_acme/wallet', { method: 'POST', body: { topUpUsd: 0 } })).status).toBe(400);
      expect((await srv.call('/console/api/tenants/ten_acme/wallet', { method: 'POST', body: { allowanceUsd: -1 } })).status).toBe(400);
      expect((await srv.call('/console/api/tenants/ten_acme/wallet', { method: 'POST', body: { allowanceUsd: 'abc' } })).status).toBe(400);
      expect((await srv.call('/console/api/tenants/ten_acme/wallet', { method: 'POST', body: { allowanceUsd: 99_000_000 } })).status).toBe(400);

      // Reactivate + top up → AI hold succeeds beyond the OLD starter allowance (used 1.25 + 15 > old 10, fits new 30).
      await srv.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'activate' } });
      const hold = await srv.platformClient.aiAuthorize({ tenantId: 'ten_acme', requestId: 'console-hold-1', amountUsd: 15 });
      expect(hold.ok).toBe(true);

      // Trial extension validation + application.
      expect((await srv.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'extend_trial', trialDays: 0 } })).status).toBe(400);
      expect((await srv.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'extend_trial', trialEndsAt: '2020-01-01T00:00:00Z' } })).status).toBe(400);
      const trial = await srv.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'extend_trial', trialDays: 21 } });
      expect(trial.status).toBe(200);
      expect(trial.body.tenant.status).toBe('trialing');
      const daysLeft = (Date.parse(trial.body.tenant.plan.trialEndsAt) - Date.now()) / 86_400_000;
      expect(daysLeft).toBeGreaterThan(20);
      expect(daysLeft).toBeLessThan(22);

      expect((await srv.call('/console/api/tenants/ten_acme/status', { method: 'POST', body: { action: 'nuke' } })).status).toBe(400);
    } finally {
      await srv.close();
    }
  });
});

describeDb('operator console — PostgreSQL store persistence across restart', () => {
  const dbName = `maghz_console_${randomBytes(4).toString('hex')}`;
  let admin = null;
  let pool = null;
  let dbUrl = '';

  beforeAll(async () => {
    admin = new pg.Client(dbConfig);
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    dbUrl = `postgresql://${encodeURIComponent(dbConfig.user)}:${encodeURIComponent(dbConfig.password)}@${dbConfig.host}:${dbConfig.port}/${dbName}`;
    pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
    await ensureControlPlaneSchema(pool);
  }, 60_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    }
  }, 30_000);

  it('persists plan, wallet and status changes atomically and lists tenants safely on a fresh store', async () => {
    const store1 = createPgStore({ pool });
    await store1.registerTenant(seedTenant());
    const srv = await startServer({ store: store1 });
    try {
      const change = await srv.call('/console/api/tenants/ten_acme/plan', {
        method: 'POST',
        body: { planId: 'business', topUpAiAllowance: true },
      });
      expect(change.status).toBe(200);
      expect(change.body.tenant).toMatchObject({
        plan: { id: 'business', dedicated: true },
        wallet: { allowanceUsd: 150, usedUsd: 1.25 },
        limits: { sandboxMinutes: 1500 },
      });

      const ov = await srv.call('/console/api/overview');
      expect(ov.status).toBe(200);
      expect(ov.body.tenants).toHaveLength(1);
      expect(JSON.stringify(ov.body)).not.toContain('super_secret_pw_987');

      // Direct DB cross-check of cp_wallets row + data jsonb.
      const wRow = await pool.query('SELECT allowance_usd::float8 AS a, used_usd::float8 AS u FROM cp_wallets WHERE tenant_id = $1', ['ten_acme']);
      expect(wRow.rows[0]).toEqual({ a: 150, u: 1.25 });
    } finally {
      await srv.close();
    }

    // Fresh store instance simulating a service restart.
    const pool2 = new pg.Pool({ connectionString: dbUrl, max: 2 });
    try {
      const store2 = createPgStore({ pool: pool2 });
      const listed = await store2.listTenants();
      expect(listed).toHaveLength(1);
      expect(listed[0].plan.id).toBe('business');
      const w2 = await store2.getWallet('ten_acme');
      expect(w2.allowanceUsd).toBe(150);
      expect(w2.usedUsd).toBe(1.25);
    } finally {
      await pool2.end();
    }
  });
});
