/**
 * Tenant bootstrap (company + first admin + canonical reference seed) tests.
 *
 * Includes end-to-end integration on REAL PostgreSQL with REAL Drizzle
 * migrations (`electron/migrationRunner.js`) and REAL login paths:
 *   - `relayLogin` via `createRelayHandler` (username `admin` + initial password)
 *   - Handoff SSO via `createHandoffHandler` + real platform HTTP `/internal/handoff/verify`
 *     (proves `adminEmail` lookup and role permissions load from seeded tables)
 *   - Idempotency (password never reset by replay, no duplicate company/rows)
 *   - Atomic rollback (broken seed rolls back company + admin together)
 *   - Job-queue `adminPassword` scrubbing on terminal completion (memory + PG)
 *   - Console `POST /console/api/tenants/:id/handoff` route contract
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import {
  bootstrapTenantDatabase,
  generateInitialPassword,
  isValidAdminPassword,
  unwrapSeedTransaction,
} from '../../../docs_dev/vercel-platform/control-plane/tenantBootstrap.mjs';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createMemoryStore, createPgStore, ensureControlPlaneSchema } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createProvisioningQueue } from '../../../docs_dev/vercel-platform/control-plane/provisionQueue.mjs';
import { createConsoleHandler } from '../../../docs_dev/vercel-platform/control-plane/console.mjs';
import { verifyPasswordNode } from '../dbPasswords.js';
import { createRelayHandler } from '../relayHandler.js';
import { createHandoffHandler } from './handoff.js';
import { createPlatformClient } from './platformClient.js';

const { Client, Pool } = pg;

const SERVICE_TOKEN = 'boot-service-token-0123456789abcdef';
const SIGNING_SECRET = 'boot-signing-secret-0123456789abcdef';
const ADMIN_TOKEN = 'boot-operator-token-0123456789abcdef';
const RELAY_SECRET = 'boot-relay-secret-0123456789abcdef';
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
    maintenanceDb: 'postgres',
  };
}

const dbConfig = resolveDbConfig();

async function probePg() {
  const c = new Client({ ...dbConfig, database: dbConfig.maintenanceDb, connectionTimeoutMillis: 2500 });
  try {
    await c.connect();
    await c.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    try { await c.end(); } catch { /* ignore */ }
  }
}

const dbAvailable = await probePg();
const describeDb = dbAvailable ? describe : describe.skip;

async function adminQuery(sql) {
  const c = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}

function dbUrlFor(name) {
  const user = encodeURIComponent(dbConfig.user);
  const pass = dbConfig.password ? `:${encodeURIComponent(dbConfig.password)}` : '';
  return `postgres://${user}${pass}@${dbConfig.host}:${dbConfig.port}/${name}`;
}

async function createTempDb(prefix) {
  const name = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await adminQuery(`CREATE DATABASE "${name}"`);
  return { name, url: dbUrlFor(name) };
}

async function dropTempDb(name) {
  try { await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } catch { /* best-effort */ }
}

async function startHttpServer(handlerFn) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handlerFn(req, res)).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'internal' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function operatorFetch(baseUrl, path, body, token = ADMIN_TOKEN) {
  return fetch(baseUrl + path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));
}

// ─── Offline unit tests ─────────────────────────────────────────────────────

describe('tenant bootstrap primitives (offline)', () => {
  it('generates strong valid initial passwords that pass policy', () => {
    const seen = new Set();
    for (let i = 0; i < 50; i++) {
      const pw = generateInitialPassword(20);
      expect(pw).toHaveLength(20);
      expect(isValidAdminPassword(pw)).toBe(true);
      expect(/[A-Z]/.test(pw)).toBe(true);
      expect(/[a-z]/.test(pw)).toBe(true);
      seen.add(pw);
    }
    expect(seen.size).toBe(50);
    expect(generateInitialPassword(4).length).toBeGreaterThanOrEqual(12);
  });

  it('unwraps only the outer standalone BEGIN;/COMMIT; and refuses malformed shapes', () => {
    const src = `BEGIN;\nDO $x$\nDECLARE n int;\nBEGIN\n  n := 1;\nEND\n$x$;\nSELECT 1;\nCOMMIT;\n`;
    const unwrapped = unwrapSeedTransaction(src);
    expect(unwrapped).not.toMatch(/^COMMIT;$/m);
    expect(unwrapped).not.toMatch(/^BEGIN;$/m);
    expect(unwrapped).toContain('BEGIN\n  n := 1;');
    expect(() => unwrapSeedTransaction('SELECT 1;')).toThrow(/exactly one/);
    expect(() => unwrapSeedTransaction('BEGIN;\nCOMMIT;\nCOMMIT;\n')).toThrow(/exactly one/);
  });

  it('rejects invalid inputs before opening a database pool', async () => {
    let called = 0;
    const poolFactory = async () => { called += 1; throw new Error('should not connect'); };
    await expect(bootstrapTenantDatabase({ databaseUrl: 'mysql://x/y', poolFactory })).rejects.toThrow(/postgres/);
    await expect(bootstrapTenantDatabase({ databaseUrl: 'postgres://u:p@localhost/db', adminEmail: 'bad-email', poolFactory })).rejects.toThrow(/adminEmail/);
    await expect(bootstrapTenantDatabase({ databaseUrl: 'postgres://u:p@localhost/db', adminUsername: 'x', poolFactory })).rejects.toThrow(/adminUsername/);
    await expect(bootstrapTenantDatabase({ databaseUrl: 'postgres://u:p@localhost/db', adminPassword: 'short12', poolFactory })).rejects.toThrow(/adminPassword/);
    await expect(bootstrapTenantDatabase({ databaseUrl: 'postgres://u:p@localhost/db', adminPassword: 'noconfdigitshere', poolFactory })).rejects.toThrow(/adminPassword/);
    expect(called).toBe(0);
  });
});

// ─── Real PostgreSQL integration ────────────────────────────────────────────

describeDb('tenant bootstrap on real PostgreSQL with real Drizzle migrations', () => {
  const db1 = { name: '', url: '' };
  const db2 = { name: '', url: '' };
  let inspectPool;

  beforeAll(async () => {
    const made1 = await createTempDb('maghz_boot');
    db1.name = made1.name;
    db1.url = made1.url;
    const { runDrizzleMigrations } = await import('../../../electron/migrationRunner.js');
    await runDrizzleMigrations({ connectionString: db1.url });
    inspectPool = new Pool({ connectionString: db1.url, max: 4 });
    // Control-plane tables live alongside tenant tables cleanly (cp_* prefix).
    await ensureControlPlaneSchema(inspectPool);
  }, 180_000);

  afterAll(async () => {
    if (inspectPool) { try { await inspectPool.end(); } catch { /* ignore */ } }
    await dropTempDb(db1.name);
    await dropTempDb(db2.name);
  }, 60_000);

  let firstResult = null;

  it('migrates + bootstraps company, admin and reference seed; admin logs in via real relay AND handoff SSO', async () => {
    const res = await bootstrapTenantDatabase({
      databaseUrl: db1.url,
      companyName: 'مؤسسة النور التجارية',
      adminEmail: 'Owner@Example.com',
    });
    firstResult = res;
    expect(res.companyCreated).toBe(true);
    expect(res.adminCreated).toBe(true);
    expect(res.alreadyBootstrapped).toBe(false);
    expect(res.adminEmail).toBe('owner@example.com');
    expect(res.adminUsername).toBe('admin');
    expect(isValidAdminPassword(res.initialPassword)).toBe(true);

    const counts = await inspectPool.query(`
      SELECT
        (SELECT count(*)::int FROM companies) AS companies,
        (SELECT count(*)::int FROM users) AS users,
        (SELECT count(*)::int FROM roles) AS roles,
        (SELECT count(*)::int FROM accounts) AS accounts,
        (SELECT count(*)::int FROM currencies) AS currencies,
        (SELECT count(*)::int FROM branches) AS branches,
        (SELECT count(*)::int FROM default_accounts) AS default_accounts,
        (SELECT count(*)::int FROM document_sequences) AS seqs
    `);
    const c = counts.rows[0];
    expect(c.companies).toBe(1);
    expect(c.users).toBe(1);
    expect(c.roles).toBeGreaterThanOrEqual(5);
    expect(c.accounts).toBeGreaterThanOrEqual(30);
    expect(c.currencies).toBeGreaterThanOrEqual(2);
    expect(c.branches).toBeGreaterThanOrEqual(1);
    expect(c.default_accounts).toBeGreaterThanOrEqual(5);
    expect(c.seqs).toBeGreaterThanOrEqual(5);

    const companyRow = await inspectPool.query('SELECT name, currency FROM companies WHERE id = $1', [res.companyId]);
    expect(companyRow.rows[0].name).toBe('مؤسسة النور التجارية');
    const userRow = await inspectPool.query('SELECT password_hash, role, is_active, email FROM users WHERE id = $1', [res.adminId]);
    expect(userRow.rows[0].role).toBe('admin');
    expect(userRow.rows[0].is_active).toBe(true);
    expect(userRow.rows[0].email).toBe('owner@example.com');
    expect(verifyPasswordNode(res.initialPassword, userRow.rows[0].password_hash)).toBe(true);
    // No shared demo accountant password account is created.
    const acctCount = await inspectPool.query("SELECT count(*)::int AS n FROM users WHERE username = 'accountant'");
    expect(acctCount.rows[0].n).toBe(0);

    // 1) Real relay password login (the exact handler mounted at /api/db).
    const relayPool = new Pool({ connectionString: db1.url, max: 3 });
    try {
      const relay = createRelayHandler({
        env: { ALLOW_PRIVATE_DB: '1', MAGHZ_RELAY_SECRET: RELAY_SECRET, NODE_ENV: 'test' },
        pgPool: () => relayPool,
        dnsLookup: async () => ['127.0.0.1'],
      });
      const loginOk = await relay.handle({
        method: 'POST',
        body: { action: 'login', databaseUrl: db1.url, username: 'admin', password: res.initialPassword },
        headers: { host: `bootco.${BASE_DOMAIN}` },
        clientIp: '127.0.0.1',
      });
      expect(loginOk.status).toBe(200);
      expect(loginOk.body.success).toBe(true);
      expect(loginOk.body.user.username).toBe('admin');
      expect(loginOk.body.token).toBeTruthy();

      const loginBad = await relay.handle({
        method: 'POST',
        body: { action: 'login', databaseUrl: db1.url, username: 'admin', password: 'WrongPassword999' },
        headers: { host: `bootco.${BASE_DOMAIN}` },
        clientIp: '127.0.0.2',
      });
      expect(loginBad.body.success).toBe(false);
    } finally {
      await relayPool.end();
    }

    // 2) Real handoff SSO against real platform HTTP + real tenant DB.
    const store = createMemoryStore({ tenants: [] });
    await store.registerTenant({
      id: 'ten_boot_1',
      slug: 'bootco',
      name: 'مؤسسة النور التجارية',
      status: 'active',
      dbUrl: db1.url,
      domains: [`bootco.${BASE_DOMAIN}`],
      features: { ai: true, handoffSso: true },
      limits: {},
    });
    const plane = createControlPlane({
      store,
      serviceToken: SERVICE_TOKEN,
      signingSecret: SIGNING_SECRET,
      baseDomain: BASE_DOMAIN,
    });
    const srv = await startHttpServer((req, res) => plane.handle(req, res));
    let handoffPool = null;
    try {
      const platformClient = createPlatformClient({
        env: { APP_MODE: 'managed', PLATFORM_URL: srv.baseUrl, PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN, MANAGED_BASE_DOMAIN: BASE_DOMAIN, NODE_ENV: 'test' },
      });
      const token = plane.createHandoffToken({ tenantId: 'ten_boot_1', email: 'owner@example.com', ttlMs: 60_000 });
      handoffPool = new Pool({ connectionString: db1.url, max: 2 });
      const handoff = createHandoffHandler({
        env: { APP_MODE: 'managed', MAGHZ_RELAY_SECRET: RELAY_SECRET },
        runtime: {
          enabled: true,
          misconfigured: false,
          resolveHost: async () => ({
            ok: true, host: `bootco.${BASE_DOMAIN}`, dbUrl: db1.url,
            tenant: { id: 'ten_boot_1', slug: 'bootco', status: 'active', plan: {} },
            features: { handoffSso: true }, readOnly: false,
          }),
          platform: { verifyHandoff: (t) => platformClient.verifyHandoff(t) },
        },
        poolFactory: () => handoffPool,
      });
      const out = { status: 0, body: null };
      await handoff.handle({ method: 'POST', body: { token }, headers: { host: `bootco.${BASE_DOMAIN}` } }, {
        status(code) { out.status = code; return { json(b) { out.body = b; } }; },
        setHeader() {},
      });
      expect(out.status).toBe(200);
      expect(out.body.success).toBe(true);
      expect(out.body.user.username).toBe('admin');
      expect(out.body.user.email).toBe('owner@example.com');
      expect(Array.isArray(out.body.permissions)).toBe(true);
      expect(out.body.permissions).toContain('*');
    } finally {
      if (handoffPool) { try { await handoffPool.end(); } catch { /* already closed by handoff */ } }
      await srv.close();
    }
  }, 180_000);

  it('is idempotent on replay without resetting password, and refuses to mint a second admin', async () => {
    const again = await bootstrapTenantDatabase({
      databaseUrl: db1.url,
      companyName: 'اسم آخر لا يجب أن يدهس الحالي',
      adminEmail: 'owner@example.com',
      adminPassword: 'CompletelyDifferent999',
    });
    expect(again.alreadyBootstrapped).toBe(true);
    expect(again.adminCreated).toBe(false);
    expect(again.companyCreated).toBe(false);
    expect(again.initialPassword).toBeNull();

    const after = await inspectPool.query(`
      SELECT
        (SELECT count(*)::int FROM companies) AS companies,
        (SELECT count(*)::int FROM users) AS users,
        (SELECT count(*)::int FROM accounts) AS accounts,
        (SELECT count(*)::int FROM roles) AS roles,
        (SELECT name FROM companies LIMIT 1) AS company_name
    `);
    expect(after.rows[0].companies).toBe(1);
    expect(after.rows[0].users).toBe(1);
    expect(after.rows[0].company_name).toBe('مؤسسة النور التجارية');
    expect(after.rows[0].accounts).toBeGreaterThanOrEqual(30);

    const u = await inspectPool.query('SELECT password_hash FROM users WHERE id = $1', [again.adminId]);
    expect(verifyPasswordNode(firstResult.initialPassword, u.rows[0].password_hash)).toBe(true);
    expect(verifyPasswordNode('CompletelyDifferent999', u.rows[0].password_hash)).toBe(false);

    // Same username 'admin' with a different email → explicit conflict, no silent mismatch.
    await expect(bootstrapTenantDatabase({
      databaseUrl: db1.url,
      adminEmail: 'other@example.com',
    })).rejects.toThrow(/different email/);
    // Different username AND different email on a non-empty DB → refuses to mint a 2nd admin.
    await expect(bootstrapTenantDatabase({
      databaseUrl: db1.url,
      adminUsername: 'second_admin',
      adminEmail: 'other2@example.com',
    })).rejects.toThrow(/refusing to create a second bootstrap admin/);
    const usersStill = await inspectPool.query('SELECT count(*)::int AS n FROM users');
    expect(usersStill.rows[0].n).toBe(1);
  }, 60_000);

  it('rolls back company and admin atomically when the reference seed fails', async () => {
    const made = await createTempDb('maghz_boot_rb');
    db2.name = made.name;
    db2.url = made.url;
    const { runDrizzleMigrations } = await import('../../../electron/migrationRunner.js');
    await runDrizzleMigrations({ connectionString: db2.url });

    await expect(bootstrapTenantDatabase({
      databaseUrl: db2.url,
      companyName: 'شركة ستُلغى',
      adminEmail: 'rb@example.com',
      seedSqlOverride: 'BEGIN;\nINSERT INTO table_that_does_not_exist_maghz VALUES (1);\nCOMMIT;\n',
    })).rejects.toThrow();

    const p = new Pool({ connectionString: db2.url, max: 1 });
    try {
      const r = await p.query('SELECT (SELECT count(*)::int FROM companies) AS c, (SELECT count(*)::int FROM users) AS u');
      expect(r.rows[0]).toEqual({ c: 0, u: 0 });
    } finally {
      await p.end();
    }
  }, 120_000);

  it('explicit adminPassword is forwarded and scrubbed from job input after completion (memory + PG)', async () => {
    // Memory store path via real queue enqueue → claim → complete.
    const memoryStore = createMemoryStore({ tenants: [] });
    const planeMem = createControlPlane({ store: memoryStore, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    let receivedPassword = null;
    const queue = createProvisioningQueue({
      plane: planeMem,
      store: memoryStore,
      provisioner: {
        provisionTenant: async (args) => {
          receivedPassword = args.adminPassword;
          return { ok: true, tenant: { id: 'ten_pq_pw' } };
        },
      },
    });
    const badShort = await queue.enqueue({ slug: 'pwshort', plan: { id: 'starter' }, adminPassword: 'tiny' });
    expect(badShort.status).toBe(400);

    const pw = 'StrongSeedPass777';
    const enq = await queue.enqueue({ slug: 'pwok', plan: { id: 'starter' }, adminEmail: 'pw@example.com', adminPassword: pw });
    expect(enq.status).toBe(202);
    const claimedPayload = memoryStore.claimNextProvisionJob({ now: Date.now() + 10 });
    // Put back so the queue itself can claim it cleanly:
    expect(claimedPayload.payload.adminPassword).toBe(pw);
    // Reset job to queued for the real runOnce call:
    memoryStore.requeueProvisionJob(claimedPayload.id, { runAfter: Date.now() - 1000 });
    const done = await queue.runOnce();
    expect(done.status).toBe('completed');
    expect(receivedPassword).toBe(pw);
    const pub = await queue.getPublicStatus({ jobId: enq.jobId });
    expect(JSON.stringify(pub)).not.toContain(pw);

    // PG store SQL path: input JSONB key removed by completeProvisionJob.
    const pgStore = createPgStore({ pool: inspectPool });
    await pgStore.enqueueProvisionJob({
      job: { id: 'prov_pw_scrub_test', slug: 'pwscrubpg', maxAttempts: 2, runAfter: 0, createdAt: Date.now() },
      input: { companyName: 'Co', adminEmail: 'a@b.co', adminPassword: pw },
    });
    const rawBefore = await inspectPool.query('SELECT input FROM cp_provision_jobs WHERE id = $1', ['prov_pw_scrub_test']);
    expect(rawBefore.rows[0].input.adminPassword).toBe(pw);
    await pgStore.claimNextProvisionJob({ now: Date.now() + 10 });
    await pgStore.completeProvisionJob('prov_pw_scrub_test', { status: 'completed', result: { ok: true } });
    const rawAfter = await inspectPool.query('SELECT status, input FROM cp_provision_jobs WHERE id = $1', ['prov_pw_scrub_test']);
    expect(rawAfter.rows[0].status).toBe('completed');
    expect(rawAfter.rows[0].input).not.toHaveProperty('adminPassword');
    expect(JSON.stringify(rawAfter.rows[0].input)).not.toContain(pw);
  });

  it('Console POST /console/api/tenants/:id/handoff mints a one-time SSO URL and enforces guards', async () => {
    const store = createMemoryStore({ tenants: [] });
    await store.registerTenant({
      id: 'ten_sso_ok', slug: 'ssook', name: 'SSO Co', status: 'active', dbUrl: 'postgres://x:y@h/db',
      domains: ['ssook.maghz.test'], adminEmail: 'boss@ssook.test',
      plan: { id: 'starter' }, features: { handoffSso: true },
    });
    await store.registerTenant({
      id: 'ten_sso_no_feat', slug: 'ssono', name: 'No SSO', status: 'active', dbUrl: 'postgres://x:y@h/db',
      plan: { id: 'free' }, features: { handoffSso: false },
    });
    await store.registerTenant({
      id: 'ten_sso_prov', slug: 'ssoprov', name: 'Prov', status: 'provisioning', dbUrl: '',
      plan: { id: 'starter' }, features: { handoffSso: true },
    });
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const consoleHandler = createConsoleHandler({
      store,
      adminToken: ADMIN_TOKEN,
      baseDomain: BASE_DOMAIN,
      mintHandoffToken: (args) => plane.createHandoffToken(args),
    });
    const srv = await startHttpServer((req, res) => consoleHandler.handle(req, res).then((handled) => (handled ? undefined : plane.handle(req, res))));
    try {
      const ok = await operatorFetch(srv.baseUrl, '/console/api/tenants/ten_sso_ok/handoff', {});
      expect(ok.status).toBe(200);
      expect(ok.data.url).toMatch(/^https?:\/\/ssook\.maghz\.test\/\?handoff=/);
      expect(ok.data.expiresInSec).toBe(120);
      expect(ok.data.email).toBe('boss@ssook.test');

      const noFeat = await operatorFetch(srv.baseUrl, '/console/api/tenants/ten_sso_no_feat/handoff', {});
      expect(noFeat.status).toBe(409);
      expect(noFeat.data.error).toBe('handoff_sso_disabled_for_plan');

      const prov = await operatorFetch(srv.baseUrl, '/console/api/tenants/ten_sso_prov/handoff', {});
      expect(prov.status).toBe(409);
      expect(prov.data.error).toBe('tenant_not_active');

      const noAuth = await operatorFetch(srv.baseUrl, '/console/api/tenants/ten_sso_ok/handoff', {}, 'wrong-token-value-000000000000');
      expect(noAuth.status).toBe(401);

      // Overview never leaks password-like fields and exposes adminEmail.
      const ov = await fetch(srv.baseUrl + '/console/api/overview', { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      const ovBody = await ov.json();
      const row = ovBody.tenants.find((t) => t.id === 'ten_sso_ok');
      expect(row.adminEmail).toBe('boss@ssook.test');
      expect(JSON.stringify(ovBody)).not.toContain('initialAdminPassword');
      expect(JSON.stringify(ovBody)).not.toContain('postgres://x:y@h');
    } finally {
      await srv.close();
    }
  });
});
