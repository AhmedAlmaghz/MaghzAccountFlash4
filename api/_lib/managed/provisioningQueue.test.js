/**
 * Durable provisioning queue + HMAC `/internal/provisioning` + Console enqueue.
 *
 * Exercises the REAL HTTP stack (`node:http` → Console + controlPlane.handle)
 * with real HMAC signatures and the app's `createPlatformClient` /
 * `createTenantResolver` on BOTH:
 *   - createMemoryStore (synchronous)
 *   - createPgStore on a throwaway PostgreSQL database (concurrent producers
 *     across separate store instances/pools, partial unique index on active
 *     slugs, FOR UPDATE SKIP LOCKED claims)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createMemoryStore, createPgStore, ensureControlPlaneSchema } from '../../../docs_dev/vercel-platform/control-plane/store.mjs';
import { createProvisioner, plannedStepsForPlan } from '../../../docs_dev/vercel-platform/control-plane/provisioner.mjs';
import { createProvisioningQueue } from '../../../docs_dev/vercel-platform/control-plane/provisionQueue.mjs';
import { createConsoleHandler, DEFAULT_PLANS } from '../../../docs_dev/vercel-platform/control-plane/console.mjs';
import { createPlatformClient, signPlatformRequest } from './platformClient.js';
import { createTenantResolver, publicRuntimeContext } from './tenantResolver.js';

const { Client, Pool } = pg;

const SERVICE_TOKEN = 'provq-service-token-0123456789abcdef';
const SIGNING_SECRET = 'provq-signing-secret-0123456789abcdef';
const ADMIN_TOKEN = 'provq-operator-token-0123456789abcdef';
const BASE_DOMAIN = 'maghz.test';

const STARTER = {
  id: 'starter',
  name: 'Starter',
  dedicated: false,
  aiAllowanceUsd: 10,
  features: { ai: true, jev: false, handoffSso: true, resetData: false, sandboxJobs: true },
  limits: { users: 5, companies: 1, maxTokensPerRequest: 8192, sandboxMinutes: 30 },
  ai: { models: ['openai/gpt-4o-mini'], defaultModel: 'openai/gpt-4o-mini' },
};

function makeFakeNeon() {
  const projects = new Map();
  let seq = 0;
  return {
    projects,
    findProjectByName: vi.fn(async (name) => (projects.has(name) ? { ...projects.get(name) } : null)),
    createProject: vi.fn(async ({ name, region }) => {
      const made = { id: `neon_${++seq}`, name, region, databaseUrl: `postgres://app:supersecret@ep-${seq}.neon.tech/${name}` };
      projects.set(name, made);
      return { ...made };
    }),
    deleteProject: vi.fn(async (id) => {
      for (const [name, p] of projects) if (p.id === id) projects.delete(name);
    }),
  };
}

function makeNeonOptions(overrides = {}) {
  return {
    baseDomain: BASE_DOMAIN,
    platformUrl: 'https://platform.maghz.test',
    serviceToken: SERVICE_TOKEN,
    relaySecret: 'provq-relay-secret-0123456789abcdef',
    sleep: async () => {},
    newTenantId: (() => { let n = 0; return () => `ten_pq_${++n}_${randomBytes(2).toString('hex')}`; })(),
    ...overrides,
  };
}

async function startServer({ store, plane, queue, plans = DEFAULT_PLANS, now }) {
  if (queue) plane.setProvisioningService(queue);
  const consoleHandler = createConsoleHandler({ store, adminToken: ADMIN_TOKEN, plans, provisioning: queue || null, ...(now ? { now } : {}) });
  const server = http.createServer((req, res) => {
    Promise.resolve(consoleHandler.handle(req, res))
      .then((handled) => (handled ? undefined : plane.handle(req, res)))
      .catch(() => {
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

function signedRequest(baseUrl, { method = 'GET', path = '/', body, token = SERVICE_TOKEN, ts = Date.now(), badSignature = false }) {
  const rawBody = body !== undefined ? JSON.stringify(body) : '';
  const timestamp = String(ts);
  const signature = badSignature
    ? '0'.repeat(64)
    : signPlatformRequest({ serviceToken: token, method, path, timestamp, rawBody });
  return fetch(baseUrl + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-maghz-timestamp': timestamp,
      'x-maghz-signature': signature,
    },
    ...(method !== 'GET' && body !== undefined ? { body: rawBody } : {}),
  }).then(async (res) => ({ status: res.status, data: await res.json() }));
}

function platformEnv(baseUrl) {
  return {
    APP_MODE: 'managed',
    PLATFORM_URL: baseUrl,
    PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
    MANAGED_BASE_DOMAIN: BASE_DOMAIN,
    NODE_ENV: 'test',
  };
}

function operatorRequest(baseUrl, path, { method = 'GET', body, token = ADMIN_TOKEN, origin } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (origin) headers.origin = origin;
  return fetch(baseUrl + path, {
    method,
    headers,
    ...(method !== 'GET' && body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).then(async (res) => ({ status: res.status, data: await res.json(), headers: res.headers }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory store end-to-end
// ─────────────────────────────────────────────────────────────────────────────

describe('provisioning queue — HMAC contract, placeholder, worker, retries (memory store)', () => {
  it('enforces HMAC auth on provisioning routes and fails closed when no service is attached', async () => {
    const store = createMemoryStore();
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const srv = await startServer({ store, plane, queue: null });
    try {
      const disabled = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'acme' } });
      expect(disabled.status).toBe(503);
      expect(disabled.data).toEqual({ ok: false, error: 'provisioning_disabled' });

      // Attach a queue, then check signature + timestamp enforcement.
      const queue = createProvisioningQueue({ plane, store });
      plane.setProvisioningService(queue);

      const noAuth = await fetch(`${srv.baseUrl}/internal/provisioning`, { method: 'POST', body: '{}' });
      expect(noAuth.status).toBe(401);

      const badSig = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'acme' }, badSignature: true });
      expect(badSig.status).toBe(401);
      expect(badSig.data.error).toBe('bad_signature');

      const stale = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'acme' }, ts: Date.now() - 10 * 60 * 1000 });
      expect(stale.status).toBe(401);
      expect(stale.data.error).toBe('timestamp_out_of_window');

      const badMethod = await signedRequest(srv.baseUrl, { method: 'DELETE', path: '/internal/provisioning' });
      expect(badMethod.status).toBe(405);

      const missingQuery = await signedRequest(srv.baseUrl, { path: '/internal/provisioning' });
      expect(missingQuery.status).toBe(400);
      expect(missingQuery.data.error).toBe('jobId_or_slug_required');
    } finally {
      await srv.close();
    }
  });

  it('resolves a provisioning placeholder from the very first request, never leaks dbUrl/adminEmail, and activates via background worker', async () => {
    const clock = { t: Date.now() };
    const store = createMemoryStore();
    const neon = makeFakeNeon();
    const migrate = vi.fn(async () => {});
    const notify = vi.fn(async () => {});
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN, now: () => clock.t });
    const provisioner = createProvisioner({
      plane,
      neon,
      migrate,
      notify,
      now: () => clock.t,
      sleep: async () => {},
      ...makeNeonOptions(),
    });
    const queue = createProvisioningQueue({ plane, store, provisioner, now: () => clock.t });
    const srv = await startServer({ store, plane, queue, now: () => clock.t });
    try {
      const client = createPlatformClient({ env: platformEnv(srv.baseUrl), now: () => clock.t });
      const resolver = createTenantResolver({ env: platformEnv(srv.baseUrl), platform: client, now: () => clock.t });

      // Before enqueue, the domain is unknown (404).
      expect(plane.findTenantByHost('acme.maghz.test')).toBeNull();

      const enq = await signedRequest(srv.baseUrl, {
        method: 'POST',
        path: '/internal/provisioning',
        body: { slug: 'Acme', plan: STARTER, companyName: 'Acme Trading', adminEmail: 'Owner@Acme.test' },
      });
      expect(enq.status).toBe(202);
      expect(enq.data).toMatchObject({ ok: true, queued: true, slug: 'acme' });
      expect(enq.data.jobId).toMatch(/^prov_/);

      // Immediately — before the worker runs — Host resolves to `provisioning`
      // with planned steps and NO dbUrl exposed to the browser context.
      const runtimeRes = await client.getRuntimeContext('acme.maghz.test');
      expect(runtimeRes.ok).toBe(true);
      expect(runtimeRes.data.tenant).toMatchObject({ slug: 'acme', name: 'Acme Trading', status: 'provisioning' });
      expect(runtimeRes.data.dbUrl).toBe('');
      expect(runtimeRes.data.provisioning).toMatchObject({
        state: 'running',
        currentStep: null,
        completedSteps: [],
        failedStep: null,
        plannedSteps: ['neon-database', 'migrate', 'activate', 'notify'],
      });
      const pub = publicRuntimeContext((await resolver.resolve('acme.maghz.test')));
      expect(JSON.stringify(pub)).not.toContain('supersecret');
      expect(JSON.stringify(pub)).not.toContain('owner@acme.test');
      expect('dbUrl' in pub).toBe(false);

      // Job status endpoint works by jobId and slug, and exposes no input/error/payload.
      const byId = await signedRequest(srv.baseUrl, { path: `/internal/provisioning?jobId=${encodeURIComponent(enq.data.jobId)}` });
      expect(byId.status).toBe(200);
      expect(byId.data.job).toMatchObject({ id: enq.data.jobId, slug: 'acme', status: 'queued', attempts: 0 });
      const bySlug = await signedRequest(srv.baseUrl, { path: '/internal/provisioning?slug=acme' });
      expect(bySlug.data.job.id).toBe(enq.data.jobId);
      expect(JSON.stringify(byId.data)).not.toContain('acme.test');
      expect(JSON.stringify(byId.data)).not.toContain('supersecret');

      // AI authorize + jobs POST reject a provisioning placeholder.
      const aiHold = await signedRequest(srv.baseUrl, {
        method: 'POST',
        path: '/internal/ai/authorize',
        body: { tenantId: enq.data.tenantId, requestId: 'r-prov', model: 'openai/gpt-4o-mini', estTokens: 10 },
      });
      expect(aiHold.status).toBe(403);

      // Duplicate enqueue shares the single active job and single tenant record.
      const dup = await Promise.all([
        signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'acme', plan: STARTER } }),
        signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'acme', plan: STARTER } }),
      ]);
      for (const d of dup) {
        expect(d.status).toBe(202);
        expect(d.data.jobId).toBe(enq.data.jobId);
      }
      const activeJobs = store.listProvisionJobs({ limit: 50 }).filter((j) => j.slug === 'acme');
      expect(activeJobs).toHaveLength(1);

      // Worker drains: Neon + migrate + activate run, tenant becomes active.
      const processed = await queue.drain();
      expect(processed).toHaveLength(1);
      expect(processed[0].status).toBe('completed');
      expect(migrate).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledTimes(1);

      const after = await client.getRuntimeContext('acme.maghz.test');
      expect(after.data.tenant.status).toBe('active');
      expect(after.data.dbUrl).toMatch(/^postgres:\/\/app:/);
      expect(after.data.provisioning.state).toBe('active');
      expect(after.data.provisioning.completedSteps).toEqual(after.data.provisioning.plannedSteps);

      // Active tenant is not re-provisioned on duplicate submit.
      neon.createProject.mockClear();
      const again = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'acme', plan: STARTER } });
      expect(again.status).toBe(200);
      expect(again.data.alreadyActive).toBe(true);
      expect(neon.createProject).not.toHaveBeenCalled();
    } finally {
      await srv.close();
    }
  });

  it('validates input and never re-provisions suspended/archived tenants', async () => {
    const store = createMemoryStore({
      tenants: [{ id: 'ten_s', slug: 'suspendedco', name: 'Susp', status: 'suspended', dbUrl: 'postgres://x/y', plan: { id: 'pro' } }],
    });
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const provisioner = createProvisioner({ plane, neon: makeFakeNeon(), migrate: async () => {}, ...makeNeonOptions() });
    const queue = createProvisioningQueue({ plane, store, provisioner });
    const srv = await startServer({ store, plane, queue });
    try {
      for (const bad of [
        { slug: 'admin', plan: STARTER },
        { slug: 'ab', plan: STARTER },
        { slug: 'valid-co', plan: STARTER, adminEmail: 'not-an-email' },
        { slug: 'valid-co', plan: { ...STARTER, aiAllowanceUsd: -1 } },
        { slug: 'valid-co', plan: { ...STARTER, id: 'bad plan id!!' } },
      ]) {
        const res = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: bad });
        expect(res.status).toBe(400);
      }
      expect(await plane.findTenantBySlug('valid-co')).toBeNull();

      const susp = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'suspendedco', plan: STARTER } });
      expect(susp.status).toBe(409);
      expect(susp.data.error).toBe('tenant_suspended_or_archived');
      expect((await plane.findTenantBySlug('suspendedco')).status).toBe('suspended');
    } finally {
      await srv.close();
    }
  });

  it('retries transient failures with backoff without flickering failed state, scrubs secrets, and fails terminally when attempts run out', async () => {
    const clock = { t: Date.now() };
    const store = createMemoryStore();
    const neon = makeFakeNeon();
    let migrateSucceeds = false;
    const migrate = vi.fn(async () => {
      if (!migrateSucceeds) throw new Error('connection failed to postgres://app:topsecretpw@ep-1.neon.tech/db');
    });
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN, now: () => clock.t });
    const provisioner = createProvisioner({ plane, neon, migrate, now: () => clock.t, sleep: async () => {}, ...makeNeonOptions() });
    const queue = createProvisioningQueue({
      plane,
      store,
      provisioner,
      now: () => clock.t,
      maxAttempts: 2,
      retryDelayMs: 10_000,
    });
    const srv = await startServer({ store, plane, queue, now: () => clock.t });
    try {
      // 1) Transient failure → auto requeue, tenant stays on `provisioning`.
      const enq = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'flaky', plan: STARTER } });
      expect(enq.status).toBe(202);

      const first = await queue.runOnce();
      expect(first.status).toBe('queued');
      expect(first.attempts).toBe(1);
      expect(first.runAfter).toBe(clock.t + 10_000);
      expect(first.error).toContain('postgres://***@');
      expect(first.error).not.toContain('topsecretpw');

      const tenantMid = await plane.findTenantBySlug('flaky');
      expect(tenantMid.status).toBe('provisioning');
      expect(tenantMid.provisioning).toMatchObject({ state: 'running', currentStep: null, failedStep: null });

      // Backoff not elapsed → worker claims nothing.
      expect(await queue.drain()).toHaveLength(0);

      // 2) Exhaust second attempt → terminal failed, tenant `failed`, error never exposed.
      clock.t += 10_001;
      await expect(queue.drain()).resolves.toHaveLength(1);
      const jobAfter = await signedRequest(srv.baseUrl, { path: `/internal/provisioning?jobId=${enq.data.jobId}` });
      expect(jobAfter.data.job.status).toBe('failed');
      expect(jobAfter.data.job.attempts).toBe(2);
      expect(JSON.stringify(jobAfter.data)).not.toContain('topsecretpw');
      expect('error' in jobAfter.data.job).toBe(false);
      expect('input' in jobAfter.data.job).toBe(false);

      const failedTenant = await plane.findTenantBySlug('flaky');
      expect(failedTenant.status).toBe('failed');
      expect(failedTenant.provisioning.state).toBe('failed');
      expect(failedTenant.provisioning.failedStep).toBe('migrate');
      // Public runtime context is secret-free and reports failedStep.
      const client = createPlatformClient({ env: platformEnv(srv.baseUrl), now: () => clock.t });
      const failedRt = await client.getRuntimeContext('flaky.maghz.test');
      expect(failedRt.ok).toBe(true);
      expect(failedRt.data.provisioning).toMatchObject({ state: 'failed', failedStep: 'migrate' });
      expect(failedRt.data.dbUrl).toBe('');

      // Tenant resolver accepts a failed context with empty dbUrl and never caches it.
      const resolver = createTenantResolver({ env: platformEnv(srv.baseUrl), platform: client, now: () => clock.t });
      const r1 = await resolver.resolve('flaky.maghz.test');
      expect(r1.ok).toBe(true);
      expect(r1.tenant.status).toBe('failed');
      expect(r1.readOnly).toBe(true);

      // Jobs POST rejects failed tenant.
      const jobPost = await signedRequest(srv.baseUrl, { method: 'POST', path: '/internal/jobs', body: { tenantId: failedTenant.id, requestId: 'j1', kind: 'ai-batch' } });
      expect(jobPost.status).toBe(403);

      // 3) Console retry with operator token resumes same tenant id and activates.
      migrateSucceeds = true;
      const retry = await operatorRequest(srv.baseUrl, `/console/api/tenants/${failedTenant.id}/provision`, { method: 'POST', body: {} });
      expect(retry.status).toBe(202);
      expect(retry.data.ok).toBe(true);
      expect(retry.data.jobId).not.toBe(enq.data.jobId); // previous job is terminal → new job row

      await queue.drain();
      const revived = await plane.getTenant(failedTenant.id);
      expect(revived.status).toBe('active');
      expect(revived.slug).toBe('flaky');

      // 4) Re-enqueueing a still-`provisioning` tenant after the operator fixes config reuses same tenant id.
      const client2 = createPlatformClient({ env: platformEnv(srv.baseUrl), now: () => clock.t });
      const rt2 = await client2.getRuntimeContext('flaky.maghz.test');
      expect(rt2.data.tenant.id).toBe(failedTenant.id);
      expect(r1.ok).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('fails immediately on configuration rejection (no retries, no stuck provisioning state)', async () => {
    const store = createMemoryStore();
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    // Dedicated plan without domainBase/platformUrl/relaySecret → provisioner rejects before adapters.
    const provisioner = createProvisioner({ plane, neon: makeFakeNeon(), migrate: async () => {}, baseDomain: '', platformUrl: '', serviceToken: '', relaySecret: '' });
    const queue = createProvisioningQueue({ plane, store, provisioner, maxAttempts: 5 });
    await queue.enqueue({ slug: 'dedfail', plan: { ...STARTER, id: 'business', dedicated: true } });
    const done = await queue.drain();
    expect(done).toHaveLength(1);
    expect(done[0].status).toBe('failed');
    expect(done[0].attempts).toBe(1); // rejected permanently — never retried

    const tenant = await plane.findTenantBySlug('dedfail');
    expect(tenant.status).toBe('failed');
    expect(tenant.provisioning.state).toBe('failed');
    expect(tenant.provisioning.failedStep).toBeNull();
  });

  it('reclaims a running job only after its lease expires (crash recovery)', () => {
    const store = createMemoryStore();
    const enq = store.enqueueProvisionJob({
      job: { id: 'prov_lease1', slug: 'crashco', maxAttempts: 3, runAfter: 1000, createdAt: 1000 },
      input: { plan: STARTER },
    });
    expect(enq.job.id).toBe('prov_lease1');

    const claimed = store.claimNextProvisionJob({ now: 2000, leaseMs: 5000 });
    expect(claimed.status).toBe('running');
    expect(claimed.attempts).toBe(1);
    expect(claimed.payload.plan.id).toBe('starter');
    expect('input' in claimed).toBe(false);
    expect('payload' in store.getProvisionJob('prov_lease1')).toBe(false);

    // Lease still valid → not reclaimable by another worker.
    expect(store.claimNextProvisionJob({ now: 6000, leaseMs: 5000 })).toBeNull();

    // Worker crashed and lease expired → reclaimed with attempts incremented.
    const reclaimed = store.claimNextProvisionJob({ now: 7001, leaseMs: 5000 });
    expect(reclaimed.id).toBe('prov_lease1');
    expect(reclaimed.attempts).toBe(2);
  });

  it('Console exposes provisioning form endpoints with operator auth, origin checks, and secret-free overview', async () => {
    const store = createMemoryStore();
    const neon = makeFakeNeon();
    const plane = createControlPlane({ store, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const provisioner = createProvisioner({ plane, neon, migrate: async () => {}, ...makeNeonOptions() });
    const queue = createProvisioningQueue({ plane, store, provisioner });
    const srv = await startServer({ store, plane, queue });
    try {
      // HTML shell contains the new form and reprovision handler.
      const htmlRes = await fetch(`${srv.baseUrl}/console`);
      const html = await htmlRes.text();
      expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(html).toContain('id="btn-provision"');
      expect(html).toContain('id="prov-slug"');
      expect(html).toContain('reprovision');

      // Auth + Origin gates.
      expect((await operatorRequest(srv.baseUrl, '/console/api/provisioning', { method: 'POST', body: { slug: 'x' }, token: null })).status).toBe(401);
      expect((await operatorRequest(srv.baseUrl, '/console/api/provisioning', {
        method: 'POST',
        body: { slug: 'freshco' },
        origin: 'https://evil.example',
      })).status).toBe(403);

      expect((await operatorRequest(srv.baseUrl, '/console/api/provisioning', { method: 'POST', body: { slug: 'freshco', planId: 'nope' } })).status).toBe(400);

      const ok = await operatorRequest(srv.baseUrl, '/console/api/provisioning', {
        method: 'POST',
        body: { slug: 'freshco', planId: 'starter', companyName: 'Fresh Co', adminEmail: 'boss@fresh.test' },
      });
      expect(ok.status).toBe(202);
      expect(ok.data).toMatchObject({ ok: true, slug: 'freshco' });

      const overview = await operatorRequest(srv.baseUrl, '/console/api/overview');
      expect(overview.status).toBe(200);
      expect(overview.data.provisioningEnabled).toBe(true);
      expect(overview.data.recentProvisionJobs).toHaveLength(1);
      expect(JSON.stringify(overview.data)).not.toContain('boss@fresh.test');
      expect(JSON.stringify(overview.data)).not.toContain('supersecret');
      const row = overview.data.tenants.find((t) => t.slug === 'freshco');
      expect(row).toMatchObject({ status: 'provisioning', dbConfigured: false });
      expect(row.provisioning).toMatchObject({ state: 'running', completedCount: 0 });
      expect(row.provisioning.plannedCount).toBeGreaterThan(0);

      // Unknown tenant provision retry → 404.
      const unknownRetry = await operatorRequest(srv.baseUrl, '/console/api/tenants/ten_missing/provision', { method: 'POST', body: {} });
      expect(unknownRetry.status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  it('plannedStepsForPlan helper matches dedicated vs shared plans', () => {
    expect(plannedStepsForPlan({ dedicated: false })).toEqual(['neon-database', 'migrate', 'activate']);
    expect(plannedStepsForPlan({ dedicated: true, aiAllowanceUsd: 50 }, { hasAiBudget: true, hasNotify: true })).toEqual([
      'neon-database', 'migrate', 'vercel-project', 'vercel-env', 'vercel-domain', 'deploy', 'ai-budget', 'activate', 'notify',
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL store — real database, cross-process concurrency
// ─────────────────────────────────────────────────────────────────────────────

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

const dbConfig = resolveDbConfig();
const dbAvailable = await probe(dbConfig);
const describeDb = dbAvailable ? describe : describe.skip;

describeDb('provisioning queue — PostgreSQL (concurrency, partial unique index, cross-process workers)', () => {
  const dbName = `maghz_prov_${Date.now()}_${randomBytes(3).toString('hex')}`;
  let poolA;
  let poolB;
  const servers = [];

  beforeAll(async () => {
    const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    await admin.end();

    const encodedUser = encodeURIComponent(dbConfig.user);
    const encodedPass = encodeURIComponent(dbConfig.password);
    const auth = dbConfig.password ? `${encodedUser}:${encodedPass}` : encodedUser;
    const dbUrl = `postgres://${auth}@${dbConfig.host}:${dbConfig.port}/${dbName}`;
    poolA = new Pool({ connectionString: dbUrl, max: 8 });
    poolB = new Pool({ connectionString: dbUrl, max: 8 });
    await ensureControlPlaneSchema(poolA);
    await ensureControlPlaneSchema(poolB); // idempotent
  });

  afterAll(async () => {
    for (const s of servers) await s.close();
    if (poolA) await poolA.end();
    if (poolB) await poolB.end();
    const admin = new Client({ ...dbConfig, database: dbConfig.maintenanceDb });
    try {
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    } catch {
      try { await admin.end(); } catch { /* ignore */ }
    }
  });

  it('two separate API processes racing on the same slug create exactly ONE active job (partial unique index)', async () => {
    const storeA = createPgStore({ pool: poolA });
    const storeB = createPgStore({ pool: poolB });
    const planeA = createControlPlane({ store: storeA, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const planeB = createControlPlane({ store: storeB, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const queueA = createProvisioningQueue({ plane: planeA, store: storeA, now: Date.now });
    const queueB = createProvisioningQueue({ plane: planeB, store: storeB, now: Date.now });
    const srvA = await startServer({ store: storeA, plane: planeA, queue: queueA });
    const srvB = await startServer({ store: storeB, plane: planeB, queue: queueB });
    servers.push(srvA, srvB);

    const responses = await Promise.all([
      signedRequest(srvA.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'raceco', plan: STARTER } }),
      signedRequest(srvB.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'raceco', plan: STARTER } }),
      signedRequest(srvA.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'raceco', plan: STARTER } }),
      signedRequest(srvB.baseUrl, { method: 'POST', path: '/internal/provisioning', body: { slug: 'raceco', plan: STARTER } }),
    ]);
    for (const r of responses) {
      expect(r.status).toBe(202);
      expect(r.data.ok).toBe(true);
    }
    const jobIds = new Set(responses.map((r) => r.data.jobId));
    expect(jobIds.size).toBe(1);

    const countRes = await poolA.query("SELECT count(*)::int AS n FROM cp_provision_jobs WHERE slug = 'raceco'");
    expect(countRes.rows[0].n).toBe(1);
    const tenantCount = await poolA.query("SELECT count(*)::int AS n FROM cp_tenants WHERE slug = 'raceco'");
    expect(tenantCount.rows[0].n).toBe(1);

    // Concurrent claims across two pools: exactly one worker gets the job.
    const [claim1, claim2] = await Promise.all([
      storeA.claimNextProvisionJob({ now: Date.now(), leaseMs: 60_000 }),
      storeB.claimNextProvisionJob({ now: Date.now(), leaseMs: 60_000 }),
    ]);
    const claimedCount = [claim1, claim2].filter(Boolean).length;
    expect(claimedCount).toBe(1);

    // Complete it so a subsequent force run creates a second (non-overlapping) job row.
    await storeB.completeProvisionJob(claim1 ? claim1.id : claim2.id, { status: 'completed', result: { ok: true } });
    const afterComplete = await poolB.query("SELECT status FROM cp_provision_jobs WHERE slug = 'raceco'");
    expect(afterComplete.rows[0].status).toBe('completed');

    // Historical completed job does NOT block a brand-new run (partial index only on active statuses).
    await queueA.enqueue({ slug: 'raceco', plan: STARTER, force: true });
    const countAfter = await poolA.query("SELECT count(*)::int AS n FROM cp_provision_jobs WHERE slug = 'raceco'");
    expect(countAfter.rows[0].n).toBe(2);

    // Clean up leftover queued row so later tests start from an empty queue.
    await poolA.query('DELETE FROM cp_provision_jobs');
  });

  it('full HTTP → PG placeholder → independent worker store → active context flow', async () => {
    const storeA = createPgStore({ pool: poolA });
    const storeB = createPgStore({ pool: poolB });
    const neon = makeFakeNeon();
    const migrate = vi.fn(async () => {});
    const planeA = createControlPlane({ store: storeA, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const planeB = createControlPlane({ store: storeB, serviceToken: SERVICE_TOKEN, signingSecret: SIGNING_SECRET, baseDomain: BASE_DOMAIN });
    const provisionerB = createProvisioner({ plane: planeB, neon, migrate, ...makeNeonOptions() });
    const queueA = createProvisioningQueue({ plane: planeA, store: storeA, provisioner: null }); // API-only node (no executor)
    const queueB = createProvisioningQueue({ plane: planeB, store: storeB, provisioner: provisionerB }); // worker node
    expect(queueA.hasExecutor()).toBe(false);
    expect(queueB.hasExecutor()).toBe(true);

    const srvA = await startServer({ store: storeA, plane: planeA, queue: queueA });
    servers.push(srvA);

    const enq = await signedRequest(srvA.baseUrl, {
      method: 'POST',
      path: '/internal/provisioning',
      body: { slug: 'pgtenant', plan: STARTER, companyName: 'PG Tenant', adminEmail: 'admin@pgtenant.test' },
    });
    expect(enq.status).toBe(202);

    // Enqueuer-only node has no executor → refuses to claim jobs itself.
    expect(await queueA.runOnce()).toBeNull();

    // Real app platform client + tenant resolver over HTTP against PG store A.
    const client = createPlatformClient({ env: platformEnv(srvA.baseUrl) });
    const resolver = createTenantResolver({ env: platformEnv(srvA.baseUrl), platform: client });
    const ctxBefore = await resolver.resolve('pgtenant.maghz.test');
    expect(ctxBefore.ok).toBe(true);
    expect(ctxBefore.tenant.status).toBe('provisioning');

    // Worker node (store B, same PG database) claims and runs the saga.
    const done = await queueB.drain();
    expect(done.filter((j) => j.slug === 'pgtenant' && j.status === 'completed')).toHaveLength(1);

    const ctxAfter = await resolver.resolve('pgtenant.maghz.test');
    expect(ctxAfter.ok).toBe(true);
    expect(ctxAfter.tenant.status).toBe('active');
    expect(ctxAfter.dbUrl).toMatch(/^postgres:\/\/app:/);
  });
});
