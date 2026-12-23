/**
 * Contract test: the app's platform client ↔ the reference control plane.
 *
 * Runs the real HTTP stack (node:http → controlPlane.handle) and drives it
 * with the real createPlatformClient / createTenantResolver code, so any
 * drift between the app and the documented internal contract (§10 of
 * docs_dev/vercel-platform/APP-CHANGES.md) fails here first.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createControlPlane } from '../../../docs_dev/vercel-platform/control-plane/controlPlane.mjs';
import { createPlatformClient, signPlatformRequest } from './platformClient.js';
import { createTenantResolver, publicRuntimeContext } from './tenantResolver.js';

const SERVICE_TOKEN = 'contract-service-token-0123456789';
const SIGNING_SECRET = 'contract-signing-secret-0123456789';
const DB_URL = 'postgres://tenant:secret@db.internal:5432/ten_acme';
const BASE_DOMAIN = 'maghz.local';

const TENANTS = [
  {
    id: 'ten_acme',
    slug: 'acme',
    name: 'Acme Trading',
    status: 'active',
    dbUrl: DB_URL,
    domains: ['erp.acme.example'],
    plan: { id: 'pro', name: 'Pro', renewsAt: '2030-02-01T00:00:00.000Z' },
    features: { ai: true, jev: true, handoffSso: true, sandboxJobs: true },
    limits: { users: 10, companies: 2, maxTokensPerRequest: 4096, sandboxMinutes: 30 },
    ai: { models: ['openai/gpt-4o-mini', 'anthropic/claude-3-5-haiku'], defaultModel: 'openai/gpt-4o-mini' },
    wallet: { allowanceUsd: 1, usedUsd: 0, periodEnd: '2030-02-01T00:00:00.000Z' },
    branding: { appName: 'Acme ERP' },
    platform: { consoleUrl: 'https://console.maghz.local' },
  },
  {
    id: 'ten_suspended',
    slug: 'suspended',
    name: 'Suspended Co',
    status: 'suspended',
    dbUrl: 'postgres://tenant:secret@db.internal:5432/ten_suspended',
    wallet: { allowanceUsd: 1, usedUsd: 0 },
  },
  {
    id: 'ten_broke',
    slug: 'broke',
    name: 'Empty Wallet',
    status: 'active',
    dbUrl: 'postgres://tenant:secret@db.internal:5432/ten_broke',
    ai: { models: ['openai/gpt-4o-mini'] },
    wallet: { allowanceUsd: 0.0001, usedUsd: 0 },
  },
];

let server;
let baseUrl;
let plane;
let client;
let clock = Date.now();
const now = () => clock;

const ENV = () => ({
  APP_MODE: 'managed',
  PLATFORM_URL: baseUrl,
  PLATFORM_SERVICE_TOKEN: SERVICE_TOKEN,
  MANAGED_BASE_DOMAIN: BASE_DOMAIN,
  NODE_ENV: 'test',
});

beforeAll(async () => {
  plane = createControlPlane({
    tenants: TENANTS,
    serviceToken: SERVICE_TOKEN,
    signingSecret: SIGNING_SECRET,
    baseDomain: BASE_DOMAIN,
    now,
    prices: { 'openai/gpt-4o-mini': 0.001, 'anthropic/claude-3-5-haiku': 0.002 },
  });
  server = http.createServer((req, res) => {
    plane.handle(req, res).catch(() => {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: 'internal' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  client = createPlatformClient({ env: ENV(), now });
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('platform contract — runtime context', () => {
  it('resolves a tenant by slug subdomain and by custom domain', async () => {
    for (const host of ['acme.maghz.local', 'erp.acme.example', 'ACME.maghz.local:443']) {
      const res = await client.getRuntimeContext(host);
      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(res.data.tenant.id).toBe('ten_acme');
      expect(res.data.dbUrl).toBe(DB_URL);
      expect(res.data.features).toEqual({ ai: true, jev: true, handoffSso: true, sandboxJobs: true });
      expect(res.data.ai.defaultModel).toBe('openai/gpt-4o-mini');
      expect(res.data.usage.aiAllowanceUsd).toBe(1);
      expect(res.data.usage.aiUsedUsd).toBe(0);
    }
  });

  it('returns 404 for an unknown host and the resolver maps it to unknown-tenant', async () => {
    const res = await client.getRuntimeContext('nope.maghz.local');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    expect(res.data.error).toBe('unknown_tenant');

    const resolver = createTenantResolver({ env: ENV(), now });
    const ctx = await resolver.resolve('nope.maghz.local');
    expect(ctx).toMatchObject({ ok: false, status: 404, code: 'unknown-tenant' });
  });

  it('the resolver accepts the platform response and projects a public context without dbUrl', async () => {
    const resolver = createTenantResolver({ env: ENV(), now });
    const ctx = await resolver.resolve('acme.maghz.local');
    expect(ctx.ok).toBe(true);
    expect(ctx.dbUrl).toBe(DB_URL);
    expect(ctx.tenant).toMatchObject({ id: 'ten_acme', slug: 'acme', status: 'active', readOnly: false });
    expect(ctx.tenant.plan).toMatchObject({ id: 'pro', name: 'Pro' });
    const pub = publicRuntimeContext(ctx);
    expect(pub.mode).toBe('managed');
    expect(JSON.stringify(pub)).not.toContain('db.internal');
    expect(pub).not.toHaveProperty('dbUrl');
  });

  it('a suspended tenant resolves as read-only', async () => {
    const resolver = createTenantResolver({ env: ENV(), now });
    const ctx = await resolver.resolve('suspended.maghz.local');
    expect(ctx.ok).toBe(true);
    expect(ctx.readOnly).toBe(true);
    expect(ctx.tenant.readOnly).toBe(true);
  });
});

describe('platform contract — AI wallet', () => {
  it('authorize is idempotent per requestId and holds the estimate once', async () => {
    const first = await client.aiAuthorize({
      tenantId: 'ten_acme', userId: 'u1', companyId: 'c1', model: 'openai/gpt-4o-mini',
      estTokens: 1000, requestId: 'req-idem-1', stream: false,
    });
    expect(first.ok).toBe(true);
    expect(first.status).toBe(200);
    expect(first.data.allowed).toBe(true);
    expect(first.data.reservationId).toMatch(/^res_/);
    // 1000 tokens × $0.001/1k = $0.001 held
    expect(first.data.remainingUsd).toBeCloseTo(0.999, 6);

    const retry = await client.aiAuthorize({
      tenantId: 'ten_acme', userId: 'u1', companyId: 'c1', model: 'openai/gpt-4o-mini',
      estTokens: 1000, requestId: 'req-idem-1', stream: false,
    });
    expect(retry.ok).toBe(true);
    expect(retry.data.reservationId).toBe(first.data.reservationId);
    expect(plane.inspect().wallets.ten_acme.reservedUsd).toBeCloseTo(0.001, 6);
  });

  it('rejects models outside the plan allow-list with 400', async () => {
    const res = await client.aiAuthorize({
      tenantId: 'ten_acme', model: 'openai/gpt-5', estTokens: 10, requestId: 'req-bad-model',
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(res.data.allowed).toBe(false);
    expect(res.data.error.message).toMatch(/model not allowed/);
  });

  it('rejects with 402 when the wallet cannot cover the estimate', async () => {
    const res = await client.aiAuthorize({
      tenantId: 'ten_broke', model: 'openai/gpt-4o-mini', estTokens: 1000, requestId: 'req-broke-1',
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(402);
    expect(res.data.allowed).toBe(false);
    expect(res.data.reservationId).toBeNull();
    expect(res.data.error.message).toMatch(/quota exceeded/);
  });

  it('rejects suspended tenants with 403', async () => {
    const res = await client.aiAuthorize({
      tenantId: 'ten_suspended', model: 'openai/gpt-4o-mini', estTokens: 10, requestId: 'req-susp-1',
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(res.data.allowed).toBe(false);
  });

  it('commit settles actual usage once and is idempotent on retry', async () => {
    const auth = await client.aiAuthorize({
      tenantId: 'ten_acme', model: 'openai/gpt-4o-mini', estTokens: 1000, requestId: 'req-commit-1',
    });
    expect(auth.ok).toBe(true);
    const payload = {
      reservationId: auth.data.reservationId, requestId: 'req-commit-1', tenantId: 'ten_acme',
      failed: false, model: 'openai/gpt-4o-mini',
      usage: { promptTokens: 200, completionTokens: 300, totalTokens: 500 },
    };
    const commit = await client.aiCommit(payload);
    expect(commit.ok).toBe(true);
    expect(commit.data.ok).toBe(true);
    // 500 tokens × $0.001/1k = $0.0005
    expect(commit.data.chargedUsd).toBeCloseTo(0.0005, 6);
    const usedAfterFirst = plane.inspect().wallets.ten_acme.usedUsd;
    expect(usedAfterFirst).toBeCloseTo(0.0005, 6);

    const retry = await client.aiCommit(payload);
    expect(retry.ok).toBe(true);
    expect(retry.data).toEqual(commit.data);
    expect(plane.inspect().wallets.ten_acme.usedUsd).toBeCloseTo(usedAfterFirst, 6);
    expect(plane.inspect().reservations['req-commit-1'].status).toBe('committed');
  });

  it('a failed request releases the hold without charging', async () => {
    const auth = await client.aiAuthorize({
      tenantId: 'ten_acme', model: 'openai/gpt-4o-mini', estTokens: 2000, requestId: 'req-fail-1',
    });
    expect(auth.ok).toBe(true);
    const before = plane.inspect().wallets.ten_acme.usedUsd;
    const commit = await client.aiCommit({
      reservationId: auth.data.reservationId, requestId: 'req-fail-1', tenantId: 'ten_acme', failed: true, model: 'openai/gpt-4o-mini',
    });
    expect(commit.ok).toBe(true);
    expect(commit.data.chargedUsd).toBe(0);
    expect(plane.inspect().wallets.ten_acme.usedUsd).toBeCloseTo(before, 6);
    expect(plane.inspect().reservations['req-fail-1'].status).toBe('released');
  });

  it('commit of an unknown reservation returns 404', async () => {
    const res = await client.aiCommit({ reservationId: 'res_missing', requestId: 'req-missing', tenantId: 'ten_acme', failed: false });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
  });
});

describe('platform contract — usage reporting', () => {
  it('accepts events (202) and deduplicates by idempotencyKey', async () => {
    const first = await client.reportUsage([
      { idempotencyKey: 'usage-1', kind: 'ai', tokens: 10 },
      { idempotencyKey: 'usage-1', kind: 'ai', tokens: 10 },
      { idempotencyKey: 'usage-2', kind: 'ai', tokens: 5 },
    ]);
    expect(first.ok).toBe(true);
    expect(first.status).toBe(202);
    expect(first.data).toEqual({ ok: true, accepted: 2 });

    const replay = await client.reportUsage([{ idempotencyKey: 'usage-1', kind: 'ai', tokens: 10 }]);
    expect(replay.status).toBe(202);
    expect(replay.data.accepted).toBe(0);
    expect(plane.inspect().usageEvents).toBe(2);
  });

  it('rejects a non-array payload with 400', async () => {
    const res = await client.reportUsage({ not: 'an array' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
  });
});

describe('platform contract — handoff SSO', () => {
  it('verifies a signed token once and returns tenantId + email', async () => {
    const token = plane.createHandoffToken({ tenantId: 'ten_acme', email: 'Owner@Acme.example' });
    const res = await client.verifyHandoff(token);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ valid: true, tenantId: 'ten_acme', email: 'owner@acme.example' });

    const replay = await client.verifyHandoff(token);
    expect(replay.ok).toBe(false);
    expect(replay.status).toBe(401);
    expect(replay.data).toEqual({ valid: false, error: 'invalid_token' });
  });

  it('rejects expired, tampered, wrong-tenant, and garbage tokens', async () => {
    const expired = plane.createHandoffToken({ tenantId: 'ten_acme', email: 'a@acme.example', ttlMs: 1000 });
    clock += 5000;
    try {
      expect((await client.verifyHandoff(expired)).status).toBe(401);
    } finally {
      clock -= 5000;
    }

    const valid = plane.createHandoffToken({ tenantId: 'ten_acme', email: 'b@acme.example' });
    const tampered = `${valid.slice(0, -2)}xx`;
    expect((await client.verifyHandoff(tampered)).status).toBe(401);

    const ghost = plane.createHandoffToken({ tenantId: 'ten_ghost', email: 'g@acme.example' });
    expect((await client.verifyHandoff(ghost)).status).toBe(401);

    expect((await client.verifyHandoff('not-a-token')).status).toBe(401);
  });
});

describe('platform contract — request authentication', () => {
  async function rawCall(path, { method = 'GET', body, timestamp = now(), signature, bearer = SERVICE_TOKEN } = {}) {
    const rawBody = body === undefined ? '' : JSON.stringify(body);
    const sig = signature ?? signPlatformRequest({ serviceToken: SERVICE_TOKEN, method, path, timestamp: String(timestamp), rawBody });
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        'x-maghz-timestamp': String(timestamp),
        'x-maghz-signature': sig,
      },
      body: rawBody === '' ? undefined : rawBody,
    });
    return { status: res.status, body: await res.json() };
  }

  it('accepts a correctly signed request', async () => {
    const res = await rawCall('/internal/runtime/context?host=acme.maghz.local');
    expect(res.status).toBe(200);
    expect(res.body.tenant.id).toBe('ten_acme');
  });

  it('rejects a wrong bearer token', async () => {
    const res = await rawCall('/internal/runtime/context?host=acme.maghz.local', { bearer: 'wrong-token-0123456789' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('unauthorized');
  });

  it('rejects a tampered body (signature mismatch)', async () => {
    const path = '/internal/ai/authorize';
    const timestamp = String(now());
    const signature = signPlatformRequest({
      serviceToken: SERVICE_TOKEN, method: 'POST', path, timestamp,
      rawBody: JSON.stringify({ tenantId: 'ten_acme', requestId: 'x' }),
    });
    const res = await rawCall(path, {
      method: 'POST', timestamp,
      body: { tenantId: 'ten_suspended', requestId: 'x' },
      signature,
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('bad_signature');
  });

  it('rejects a timestamp outside the replay window', async () => {
    const stale = now() - 10 * 60 * 1000;
    const res = await rawCall('/internal/runtime/context?host=acme.maghz.local', { timestamp: stale });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('timestamp_out_of_window');
  });

  it('rejects a signature computed over a different path', async () => {
    const timestamp = String(now());
    const signature = signPlatformRequest({
      serviceToken: SERVICE_TOKEN, method: 'GET',
      path: '/internal/runtime/context?host=acme.maghz.local', timestamp, rawBody: '',
    });
    const res = await rawCall('/internal/runtime/context?host=suspended.maghz.local', { timestamp, signature });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('bad_signature');
  });
});

describe('platform contract — sandbox jobs (Phase D)', () => {
  it('queues a job idempotently per requestId and returns 202', async () => {
    const first = await client.createJob({
      tenantId: 'ten_acme', userId: 'u1', companyId: 'c1', kind: 'ai-batch', estMinutes: 5, requestId: 'job-req-1', payload: { batchId: 'b1' },
    });
    expect(first.ok).toBe(true);
    expect(first.status).toBe(202);
    expect(first.data.ok).toBe(true);
    expect(first.data.jobId).toMatch(/^job_/);
    expect(first.data.status).toBe('queued');

    const retry = await client.createJob({
      tenantId: 'ten_acme', userId: 'u1', companyId: 'c1', kind: 'ai-batch', estMinutes: 5, requestId: 'job-req-1', payload: { batchId: 'b1' },
    });
    expect(retry.status).toBe(202);
    expect(retry.data.jobId).toBe(first.data.jobId);
    expect(Object.keys(plane.inspect().jobs)).toHaveLength(1);

    const job = plane.inspect().jobs[first.data.jobId];
    expect(job).toMatchObject({ tenantId: 'ten_acme', userId: 'u1', companyId: 'c1', kind: 'ai-batch', estMinutes: 5, status: 'queued' });
  });

  it('rejects estimates above limits.sandboxMinutes (402) and tenants without the feature (403)', async () => {
    const tooBig = await client.createJob({
      tenantId: 'ten_acme', kind: 'ai-batch', estMinutes: 60, requestId: 'job-req-2',
    });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.status).toBe(402);

    const noFeature = await client.createJob({
      tenantId: 'ten_broke', kind: 'ai-batch', estMinutes: 1, requestId: 'job-req-3',
    });
    expect(noFeature.ok).toBe(false);
    expect(noFeature.status).toBe(403);

    const badKind = await client.createJob({
      tenantId: 'ten_acme', kind: 'Not A Kind!', estMinutes: 1, requestId: 'job-req-4',
    });
    expect(badKind.status).toBe(400);

    const noRequestId = await client.createJob({ tenantId: 'ten_acme', kind: 'ai-batch', estMinutes: 1 });
    expect(noRequestId.status).toBe(400);
  });

  it('returns a job only to its owning tenant', async () => {
    const created = await client.createJob({
      tenantId: 'ten_acme', kind: 'report-export', estMinutes: 1, requestId: 'job-req-5', payload: { report: 'sales' },
    });
    expect(created.status).toBe(202);
    const jobId = created.data.jobId;

    const own = await client.getJob({ jobId, tenantId: 'ten_acme' });
    expect(own.ok).toBe(true);
    expect(own.data.job).toMatchObject({ id: jobId, kind: 'report-export', status: 'queued' });

    const foreign = await client.getJob({ jobId, tenantId: 'ten_broke' });
    expect(foreign.ok).toBe(false);
    expect(foreign.status).toBe(404);

    const missing = await client.getJob({ jobId: 'job_missing', tenantId: 'ten_acme' });
    expect(missing.status).toBe(404);
  });
});
