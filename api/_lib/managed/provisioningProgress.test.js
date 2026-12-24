/**
 * Provisioning progress persistence + live provisioning screen context.
 *
 * While a tenant is `provisioning` its `dbUrl` is not yet written by the
 * provisioner. Previously `tenantResolver` rejected any context without
 * `dbUrl` (502 `platform-bad-response`), so `/api/runtime-config` failed and
 * the browser showed the boot error screen instead of the auto-polling
 * provisioning screen — and `provisioning` progress lived only in a local
 * Map of the provisioner process.
 *
 * This suite verifies:
 *  - progress is mirrored onto the tenant record in the store (survives
 *    instances, never contains error strings or credentials);
 *  - `/internal/runtime/context` → `tenantResolver` → `publicRuntimeContext`
 *    carries it without leaking `dbUrl` or secrets;
 *  - provisioning contexts bypass the 60s resolver cache so polling sees
 *    step-by-step updates, and every data-plane gate still blocks them;
 *  - completion activates the tenant and failure marks `provisioning` failed
 *    without exposing error details publicly.
 */

import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createMemoryStore } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createProvisioner } from '../../../docs_dev/vercel-platform/control-plane/provisioner.mjs';
import { createPlatformClient } from './platformClient.js';
import { createTenantResolver, publicRuntimeContext } from './tenantResolver.js';
import { createRelayHandler } from '../relayHandler.js';

const SERVICE_TOKEN = 'prov-progress-service-token-0123456789';
const SIGNING_SECRET = 'prov-progress-signing-secret-0123456789';
const BASE_DOMAIN = 'maghz.test';
const SECRET = 'neon-secret-password-XYZ';
const DB_URL = `postgres://tenant:${SECRET}@ep-test.neon.tech/maghz-newco`;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function startHarness({ migrateImpl } = {}) {
  const store = createMemoryStore({ tenants: [] });
  const plane = createControlPlane({
    store,
    serviceToken: SERVICE_TOKEN,
    signingSecret: SIGNING_SECRET,
    baseDomain: BASE_DOMAIN,
  });
  const server = http.createServer((req, res) => {
    plane.handle(req, res).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const env = {
    APP_MODE: 'managed',
    PLATFORM_URL: `http://127.0.0.1:${port}`,
    PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
    MAGHZ_RELAY_SECRET: SERVICE_TOKEN,
    MAGHZ_RELAY_SIGNING_SECRET: SIGNING_SECRET,
    MANAGED_BASE_DOMAIN: BASE_DOMAIN,
    NODE_ENV: 'test',
  };
  const client = createPlatformClient({ env });
  const resolver = createTenantResolver({ env, platform: client, cacheTtlMs: 60_000 });

  const migrateGate = deferred();
  const neon = {
    findProjectByName: async () => null,
    createProject: async () => ({ id: 'prj_neon_1', databaseUrl: DB_URL }),
    deleteProject: async () => {},
  };
  let clock = 1_700_000_000_000;
  const provisioner = createProvisioner({
    plane,
    neon,
    migrate: async (args) => {
      if (migrateImpl) return migrateImpl(args, migrateGate);
      await migrateGate.promise;
    },
    now: () => ++clock,
    baseDomain: BASE_DOMAIN,
    platformUrl: `http://127.0.0.1:${port}`,
    serviceToken: SERVICE_TOKEN,
    relaySecret: 'relay-secret-0123456789abcdef',
  });

  return {
    plane,
    store,
    resolver,
    client,
    provisioner,
    migrateGate,
    env,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const PLAN = { id: 'starter', name: 'Starter', dedicated: false, aiAllowanceUsd: 5, features: {}, limits: { users: 5 } };

async function waitForCond(fn, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('condition timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function relayPing(ctx) {
  const targets = [];
  const relay = createRelayHandler({
    env: { MAGHZ_RELAY_SECRET: SERVICE_TOKEN, ALLOW_PRIVATE_DB: '1' },
    pgPool: (parsed) => { targets.push(parsed); return { query: async () => ({ rows: [] }), end: async () => {} }; },
    managed: {
      enabled: true,
      misconfigured: false,
      resolveHost: async () => ctx,
      platform: null,
      resetCache: () => {},
    },
  });
  return relay.handle({ method: 'POST', body: { action: 'login', username: 'admin', password: 'x' }, headers: { host: 'newco.maghz.test' }, clientIp: '1.1.1.1' }).then((r) => ({ ...r, targets }));
}

describe('provisioning progress — persisted store state and safe context projection', () => {
  it('persists live step progress without secrets and serves it through resolver while dbUrl is still empty', async () => {
    const h = await startHarness();
    try {
      const runPromise = h.provisioner.provisionTenant({ slug: 'newco', plan: PLAN, companyName: 'NewCo' });
      const tenant = await waitForCond(() => {
        const t = h.plane.getTenant('newco') || h.store.findTenantBySlug('newco');
        return t && t.provisioning && t.provisioning.currentStep === 'migrate' ? t : null;
      });
      expect(tenant.status).toBe('provisioning');
      expect(tenant.dbUrl || '').toBe('');
      expect(tenant.provisioning.state).toBe('running');
      expect(tenant.provisioning.completedSteps).toEqual(['neon-database']);
      expect(tenant.provisioning.plannedSteps).toEqual(['neon-database', 'migrate', 'activate']);
      expect(JSON.stringify(tenant.provisioning)).not.toContain(SECRET);

      // Public context via real resolver + publicRuntimeContext.
      const resolved = await h.resolver.resolve('newco.maghz.test');
      expect(resolved.ok).toBe(true);
      expect(resolved.tenant.status).toBe('provisioning');
      expect(resolved.dbUrl).toBe('');
      expect(resolved.provisioning.currentStep).toBe('migrate');
      const pub = publicRuntimeContext(resolved);
      expect('dbUrl' in pub).toBe(false);
      expect(pub.provisioning.completedSteps).toEqual(['neon-database']);

      h.migrateGate.resolve();
      const result = await runPromise;
      expect(result.ok).toBe(true);
      expect(result.tenant.status).toBe('active');
      expect(result.tenant.provisioning.state).toBe('active');
      expect(result.tenant.provisioning.completedSteps).toEqual(['neon-database', 'migrate', 'activate']);
      expect(result.tenant.provisioning.finishedAt).not.toBeNull();
    } finally {
      h.migrateGate.resolve();
      await h.close();
    }
  });

  it('bypasses resolver caching for provisioning contexts and never caches them over ready contexts', async () => {
    const h = await startHarness({
      migrateImpl: async (_args, firstGate) => {
        await firstGate.promise; // neon-database completes, migrate still running
      },
    });
    try {
      const p1 = h.provisioner.provisionTenant({ slug: 'newco', plan: PLAN });
      await waitForCond(async () => {
        const r = await h.resolver.resolve('newco.maghz.test');
        return r.ok && r.provisioning?.currentStep === 'migrate';
      });
      // Let migrate finish; the next step (`activate`) completes and sets active.
      h.migrateGate.resolve();
      await p1;
  
      // Because `provisioning` contexts were NOT cached, the resolver sees `active` immediately.
      const after = await h.resolver.resolve('newco.maghz.test');
      expect(after.ok).toBe(true);
      expect(after.tenant.status).toBe('active');
      expect(after.dbUrl).toBe(DB_URL);
    } finally {
      h.migrateGate.resolve();
      await h.close();
    }
  });

  it('relay and non-provisioning contexts remain fail-closed when dbUrl is missing', async () => {
    // Active tenant without dbUrl is still rejected by normalizeContext.
    const store = createMemoryStore({
      tenants: [{
        id: 'ten_bad', slug: 'nodbn', name: 'Broken', status: 'active', dbUrl: '',
        domains: ['nodbn.maghz.test'], plan: { id: 'p' }, features: {}, limits: {},
      }],
    });
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const server = http.createServer((req, res) => { plane.handle(req, res); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = createPlatformClient({
        env: {
          APP_MODE: 'managed',
          PLATFORM_URL: `http://127.0.0.1:${server.address().port}`,
          PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
          MANAGED_BASE_DOMAIN: BASE_DOMAIN,
          NODE_ENV: 'test',
        },
      });
      const resolver = createTenantResolver({ env: {}, platform: client });
      const res = await resolver.resolve('nodbn.maghz.test');
      expect(res.ok).toBe(false);
      expect(res.code).toBe('platform-bad-response');
    } finally {
      await new Promise((r) => server.close(r));
    }

    // A provisioning context (empty dbUrl) is rejected by the relay with 423 before opening any pool.
    const provCtx = { ok: true, host: 'newco.maghz.test', dbUrl: '', tenant: { id: 'ten_p', status: 'provisioning' }, features: {}, limits: {} };
    const relayRes = await relayPing(provCtx);
    expect(relayRes.status).toBe(423);
    expect(relayRes.body.code).toBe('tenant-provisioning');
    expect(relayRes.targets).toHaveLength(0);
  });

  it('marks failed runs in provisioning without persisting secret error messages', async () => {
    const h = await startHarness({
      migrateImpl: async () => { throw new Error(`connection failed: password ${SECRET} authentication rejected`); },
    });
    try {
      const result = await h.provisioner.provisionTenant({ slug: 'newco', plan: PLAN });
      expect(result.ok).toBe(false);
      expect(result.tenant.status).toBe('failed');
      expect(result.tenant.provisioning).toMatchObject({
        state: 'failed',
        failedStep: 'migrate',
        completedSteps: ['neon-database'],
      });
      expect(result.tenant.provisioning.finishedAt).not.toBeNull();
      expect(JSON.stringify(result.tenant.provisioning)).not.toContain(SECRET);
      // Internal run record still carries the diagnostic error (for operators).
      expect(result.run.error.step).toBe('migrate');

      // Platform context returns only whitelisted fields for this failed tenant.
      const ctxRes = await h.client.getRuntimeContext('newco.maghz.test');
      expect(ctxRes.data.tenant.status).toBe('failed');
      expect(ctxRes.data.provisioning.state).toBe('failed');
      expect('error' in ctxRes.data.provisioning).toBe(false);
      expect('steps' in ctxRes.data.provisioning).toBe(false); // raw run steps with details not exposed
    } finally {
      await h.close();
    }
  });

  it('whitelists /internal/runtime/context provisioning fields even if extra fields are stored', async () => {
    const store = createMemoryStore({
      tenants: [{
        id: 'ten_w', slug: 'wl', name: 'WL', status: 'provisioning', dbUrl: '',
        domains: [], plan: null, features: {}, limits: {},
        provisioning: {
          state: 'running', currentStep: 'migrate', completedSteps: ['neon-database'],
          failedStep: null, plannedSteps: ['neon-database', 'migrate'],
          startedAt: 100, finishedAt: null,
          errorMessage: `failed at ${DB_URL}`, dbUrl: DB_URL, nested: { token: 'tok' },
        },
      }],
    });
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const server = http.createServer((req, res) => { plane.handle(req, res); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = createPlatformClient({
        env: {
          APP_MODE: 'managed',
          PLATFORM_URL: `http://127.0.0.1:${server.address().port}`,
          PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
          MANAGED_BASE_DOMAIN: BASE_DOMAIN,
          NODE_ENV: 'test',
        },
      });
      const ctxRes = await client.getRuntimeContext('wl.maghz.test');
      expect(ctxRes.status).toBe(200);
      expect(JSON.stringify(ctxRes.data.provisioning)).not.toContain(SECRET);
      expect(ctxRes.data.provisioning).toEqual({
        state: 'running', currentStep: 'migrate', completedSteps: ['neon-database'],
        failedStep: null, plannedSteps: ['neon-database', 'migrate'],
        startedAt: 100, finishedAt: null,
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
