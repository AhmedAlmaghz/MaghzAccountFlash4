import { describe, it, expect, vi } from 'vitest';
import { createJobsHandler } from './jobs.js';
import { issueRelayToken } from '../relayAuth.js';

const ENV = { MAGHZ_RELAY_SECRET: 'test-secret-that-is-long-enough-0123456789' };
const DB_URL = 'postgres://u:p@db.example.com:5432/tenant';
const CID = '00000000-0000-0000-0000-000000000001';
const UID = '00000000-0000-0000-0000-000000000099';
const HOST = 'acme.maghz.app';
const NOW = 1_700_000_000_000;

function tenantCtx(overrides = {}) {
  return {
    ok: true,
    host: HOST,
    dbUrl: DB_URL,
    tenant: { id: 'ten_1', slug: 'acme', status: 'active', readOnly: false, plan: null },
    readOnly: false,
    features: { sandboxJobs: true },
    limits: { sandboxMinutes: 30 },
    ai: {},
    usage: null,
    branding: {},
    platform: {},
    ...overrides,
  };
}

function token({ role = 'admin', permissions = [], databaseUrl = DB_URL } = {}) {
  return issueRelayToken({ databaseUrl, userId: UID, companyId: CID, role, permissions }, ENV, NOW);
}

function makeRes() {
  const out = { status: 0, body: null, headers: {} };
  return {
    out,
    res: {
      status(code) { out.status = code; return { json(b) { out.body = b; } }; },
      setHeader(k, v) { out.headers[k] = v; },
    },
  };
}

function setup({
  ctx = tenantCtx(),
  createJob,
  getJob,
  disabled = false,
  misconfigured = false,
  env = ENV,
} = {}) {
  const createJobMock = createJob || vi.fn(async () => ({ ok: true, status: 202, data: { jobId: 'job_1', status: 'queued' } }));
  const getJobMock = getJob || vi.fn(async () => ({ ok: true, status: 200, data: { job: { id: 'job_1', status: 'queued' } } }));
  const runtime = {
    enabled: !disabled,
    misconfigured,
    resolveHost: vi.fn(async () => ctx),
    platform: { createJob: createJobMock, getJob: getJobMock },
  };
  const handler = createJobsHandler({ runtime, env, now: () => NOW });
  return { handler, createJob: createJobMock, getJob: getJobMock, runtime };
}

async function call(handler, {
  method = 'POST',
  body,
  headers = { host: HOST, authorization: `Bearer ${token()}` },
  url = '/api/jobs',
} = {}) {
  const { res, out } = makeRes();
  await handler.handle({ method, body, headers, url }, res);
  return out;
}

describe('managed jobs — availability and authentication', () => {
  it('is 404 when managed mode is off (self-hosted never exposes it)', async () => {
    const { handler, createJob } = setup({ disabled: true });
    const out = await call(handler, { body: { kind: 'ai-batch' } });
    expect(out.status).toBe(404);
    expect(out.body.code).toBe('not-managed');
    expect(createJob).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when managed mode is misconfigured', async () => {
    const { handler } = setup({ misconfigured: true });
    const out = await call(handler, { body: { kind: 'ai-batch' } });
    expect(out.status).toBe(503);
    expect(out.body.code).toBe('platform-unavailable');
  });

  it('requires a bearer session bound to the tenant database', async () => {
    const { handler } = setup();
    const missing = await call(handler, { body: { kind: 'ai-batch' }, headers: { host: HOST } });
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe('session-required');

    const foreign = await call(handler, {
      body: { kind: 'ai-batch' },
      headers: { host: HOST, authorization: `Bearer ${token({ databaseUrl: 'postgres://u:p@db.example.com:5432/other' })}` },
    });
    expect(foreign.status).toBe(401);
    expect(foreign.body.code).toBe('session-expired');
  });

  it('maps tenant status to 423 / 410 / 403 and resolver failures to their status', async () => {
    const prov = setup({ ctx: tenantCtx({ tenant: { id: 'ten_1', status: 'provisioning' } }) });
    expect((await call(prov.handler, { body: { kind: 'ai-batch' } })).status).toBe(423);

    const arch = setup({ ctx: tenantCtx({ tenant: { id: 'ten_1', status: 'archived' } }) });
    expect((await call(arch.handler, { body: { kind: 'ai-batch' } })).status).toBe(410);

    const susp = setup({ ctx: tenantCtx({ tenant: { id: 'ten_1', status: 'suspended' }, readOnly: true }) });
    const r = await call(susp.handler, { body: { kind: 'ai-batch' } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('tenant-suspended');

    const unknown = setup({ ctx: { ok: false, status: 404, code: 'unknown-tenant', error: 'unknown host' } });
    const u = await call(unknown.handler, { body: { kind: 'ai-batch' } });
    expect(u.status).toBe(404);
    expect(u.body.code).toBe('unknown-tenant');
  });

  it('is 403 sandbox-disabled unless the plan enables features.sandboxJobs', async () => {
    const { handler, createJob } = setup({ ctx: tenantCtx({ features: {} }) });
    const out = await call(handler, { body: { kind: 'ai-batch' } });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('sandbox-disabled');
    expect(createJob).not.toHaveBeenCalled();
  });
});

describe('managed jobs — creating a job', () => {
  it('queues an allowed job and returns 202 with jobId/status', async () => {
    const { handler, createJob } = setup();
    const out = await call(handler, {
      body: { kind: 'ai-batch', estMinutes: 5, payload: { batchId: 'b1' }, requestId: 'req-1' },
    });
    expect(out.status).toBe(202);
    expect(out.body).toEqual({ success: true, jobId: 'job_1', status: 'queued' });
    expect(out.headers['Cache-Control']).toMatch(/no-store/);
    expect(createJob).toHaveBeenCalledWith({
      tenantId: 'ten_1',
      userId: UID,
      companyId: CID,
      kind: 'ai-batch',
      estMinutes: 5,
      requestId: 'req-1',
      payload: { batchId: 'b1' },
    });
  });

  it('rejects an unknown kind with 400 and a viewer without the permission with 403', async () => {
    const { handler, createJob } = setup();
    const unknown = await call(handler, { body: { kind: 'rm-rf' } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('unknown-job-kind');

    const forbidden = await call(handler, {
      body: { kind: 'ai-batch' },
      headers: { host: HOST, authorization: `Bearer ${token({ role: 'viewer', permissions: [] })}` },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('forbidden');
    expect(createJob).not.toHaveBeenCalled();
  });

  it('enforces limits.sandboxMinutes before calling the platform', async () => {
    const none = setup({ ctx: tenantCtx({ limits: {} }) });
    const r1 = await call(none.handler, { body: { kind: 'ai-batch' } });
    expect(r1.status).toBe(403);
    expect(r1.body).toMatchObject({ code: 'plan-limit-reached', limit: 'sandboxMinutes', max: 0 });
    expect(none.createJob).not.toHaveBeenCalled();

    const small = setup({ ctx: tenantCtx({ limits: { sandboxMinutes: 5 } }) });
    const r2 = await call(small.handler, { body: { kind: 'ai-batch', estMinutes: 10 } });
    expect(r2.status).toBe(403);
    expect(r2.body).toMatchObject({ code: 'plan-limit-reached', limit: 'sandboxMinutes', max: 5, current: 10 });
    expect(small.createJob).not.toHaveBeenCalled();

    const bad = await call(small.handler, { body: { kind: 'ai-batch', estMinutes: 0 } });
    expect(bad.status).toBe(400);
  });

  it('maps platform refusals and failures to relay errors', async () => {
    const limited = setup({
      createJob: vi.fn(async () => ({ ok: false, status: 402, data: { ok: false, error: { message: 'job estimate exceeds sandbox minutes allowance' } } })),
    });
    const r1 = await call(limited.handler, { body: { kind: 'ai-batch', estMinutes: 3 } });
    expect(r1.status).toBe(403);
    expect(r1.body.code).toBe('plan-limit-reached');
    expect(r1.body.error).toMatch(/sandbox minutes/);

    const down = setup({ createJob: vi.fn(async () => ({ ok: false, status: 0, error: 'network' })) });
    const r2 = await call(down.handler, { body: { kind: 'ai-batch' } });
    expect(r2.status).toBe(503);
    expect(r2.body.code).toBe('platform-unavailable');

    const boom = setup({ createJob: vi.fn(async () => { throw new Error('boom'); }) });
    const r3 = await call(boom.handler, { body: { kind: 'ai-batch' } });
    expect(r3.status).toBe(503);
  });

  it('rejects oversized bodies with 413', async () => {
    const { handler, createJob } = setup();
    const out = await call(handler, { body: { kind: 'ai-batch', payload: { blob: 'x'.repeat(70 * 1024) } } });
    expect(out.status).toBe(413);
    expect(out.body.code).toBe('too-large');
    expect(createJob).not.toHaveBeenCalled();
  });
});

describe('managed jobs — status polling', () => {
  it('returns the job for its owning tenant', async () => {
    const { handler, getJob } = setup();
    const out = await call(handler, { method: 'GET', url: '/api/jobs?jobId=job_1' });
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ success: true, job: { id: 'job_1', status: 'queued' } });
    expect(getJob).toHaveBeenCalledWith({ jobId: 'job_1', tenantId: 'ten_1' });
  });

  it('requires jobId (400) and maps unknown jobs to 404', async () => {
    const missing = await call(setup().handler, { method: 'GET', url: '/api/jobs' });
    expect(missing.status).toBe(400);

    const notFound = setup({ getJob: vi.fn(async () => ({ ok: false, status: 404, data: { ok: false, error: 'unknown_job' } })) });
    const r = await call(notFound.handler, { method: 'GET', url: '/api/jobs?jobId=job_x' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('unknown-job');
  });

  it('rejects unsupported methods with 405 and Allow header', async () => {
    const out = await call(setup().handler, { method: 'DELETE' });
    expect(out.status).toBe(405);
    expect(out.headers.Allow).toBe('GET, POST');
  });
});
