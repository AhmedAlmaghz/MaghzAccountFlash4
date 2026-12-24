/**
 * Reference control plane for managed hosting — internal contract.
 *
 * This is the minimal, dependency-free implementation of the internal
 * endpoints the managed runtime calls (see docs_dev/vercel-platform/
 * APP-CHANGES.md §10). It is a REFERENCE for the real platform service:
 *
 *   GET  /internal/runtime/context?host=   → tenant + dbUrl + plan/limits
 *   POST /internal/ai/authorize            → hold wallet credit (idempotent)
 *   POST /internal/ai/commit               → settle actual usage / release
 *   POST /internal/usage                   → idempotent usage events (202)
 *   POST /internal/handoff/verify          → verify a signed SSO token once
 *   POST /internal/jobs                    → queue a sandbox job (Phase D)
 *   GET  /internal/jobs?jobId=&tenantId=   → job status for the owning tenant
 *   POST /internal/provisioning            → enqueue tenant provisioning (durable)
 *   GET  /internal/provisioning?jobId=|slug= → secret-free provisioning job status
 *
 * Authentication on every request:
 *   authorization: Bearer <PLATFORM_SERVICE_TOKEN>
 *   x-maghz-timestamp: <unix ms>          (rejected outside ±5 minutes)
 *   x-maghz-signature: hex(HMAC-SHA256(serviceToken,
 *       METHOD + "\n" + pathWithQuery + "\n" + timestamp + "\n" + rawBody))
 *
 * State lives in a store (`store.mjs`): `createMemoryStore` (in-process,
 * synchronous — tests/demo) or `createPgStore` (PostgreSQL, transactional,
 * shared across processes). The business logic here is identical for both;
 * every store call is awaited, so the exported helpers return a value for
 * the memory store and a Promise for the PG store.
 */

import { createHmac, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { createMemoryStore } from './store.mjs';
import { periodOf } from './computeUsage.mjs';

const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_PRICE_PER_1K_USD = 0.0005;
const MAX_BODY_BYTES = 1024 * 1024;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const p = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = p + '='.repeat((4 - (p.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/** Constant-time comparison for arbitrary-length secrets. */
function safeEqual(a, b) {
  const x = createHash('sha256').update(String(a ?? '')).digest();
  const y = createHash('sha256').update(String(b ?? '')).digest();
  return timingSafeEqual(x, y);
}

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6;
}

function isThenable(value) {
  return value && typeof value.then === 'function';
}

function normalizeHost(host) {
  const raw = String(Array.isArray(host) ? host[0] : host || '').split(',')[0].trim().toLowerCase();
  if (!raw) return '';
  const withoutPort = raw.startsWith('[') ? raw : raw.replace(/:\d+$/, '');
  return withoutPort.replace(/\.$/, '');
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('body too large');
      err.code = 'TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createControlPlane({
  tenants = [],
  store = null,
  serviceToken,
  signingSecret,
  baseDomain = '',
  now = () => Date.now(),
  replayWindowMs = DEFAULT_REPLAY_WINDOW_MS,
  prices = {},
  defaultPricePer1kUsd = DEFAULT_PRICE_PER_1K_USD,
  provisioningService = null,
} = {}) {
  if (!serviceToken || String(serviceToken).length < 16) {
    throw new Error('serviceToken of at least 16 characters is required');
  }
  if (!signingSecret || String(signingSecret).length < 16) {
    throw new Error('signingSecret of at least 16 characters is required');
  }
  if (store && (typeof store.getTenant !== 'function' || typeof store.authorizeHold !== 'function')) {
    throw new Error('store must implement the control-plane store interface (see store.mjs)');
  }

  const base = String(baseDomain || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  const activeStore = store || createMemoryStore({ tenants });
  const JOB_KIND_RE = /^[a-z][a-z0-9-]{1,39}$/;
  const MAX_JOB_PAYLOAD_BYTES = 32 * 1024;

  function findByBaseDomain(h) {
    if (!base || !h.endsWith(`.${base}`)) return null;
    const slug = h.slice(0, -(base.length + 1));
    if (!slug || slug.includes('.')) return null;
    return activeStore.findTenantBySlug(slug);
  }

  /** Sync for the memory store, Promise for the PG store. */
  function findTenantByHost(host) {
    const h = normalizeHost(host);
    if (!h) return null;
    const direct = activeStore.findTenantByDomain(h);
    if (isThenable(direct)) return direct.then((t) => t || findByBaseDomain(h));
    return direct || findByBaseDomain(h);
  }

  function findTenantBySlug(slug) {
    return activeStore.findTenantBySlug(String(slug || '').trim().toLowerCase());
  }

  /** Register a new tenant (used by the provisioner). Idempotency is the
   * caller's job; duplicate id or slug throws. */
  function registerTenant(tenant) {
    if (!tenant || typeof tenant !== 'object' || !tenant.id) throw new Error('tenant id is required');
    return activeStore.registerTenant(tenant);
  }

  /** Patch a tenant (status transitions, dbUrl, plan changes). */
  function updateTenant(tenantId, patch = {}) {
    return activeStore.updateTenant(String(tenantId || ''), patch || {});
  }

  function getTenant(tenantId) {
    return activeStore.getTenant(String(tenantId || ''));
  }

  async function remainingOf(tenantId) {
    const w = await activeStore.getWallet(tenantId);
    if (!w) return 0;
    return Math.max(0, roundUsd(w.allowanceUsd - w.usedUsd - w.reservedUsd));
  }

  async function sandboxUsageOf(tenant) {
    const limitMinutes = Number(tenant.limits && tenant.limits.sandboxMinutes) || 0;
    const period = periodOf(now());
    const usedMinutes = typeof activeStore.getComputeUsage === 'function'
      ? Number(await activeStore.getComputeUsage(tenant.id, period)) || 0
      : 0;
    return {
      usedMinutes,
      limitMinutes,
      remainingMinutes: Math.max(0, limitMinutes - usedMinutes),
      period,
    };
  }

  /**
   * Public, secret-free projection of `tenant.provisioning` for
   * `/internal/runtime/context` — whitelisted fields only (step names and
   * timestamps, never error messages, URLs or credentials).
   */
  function publicProvisioningOf(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    return {
      state: typeof raw.state === 'string' ? raw.state : 'running',
      currentStep: typeof raw.currentStep === 'string' ? raw.currentStep : null,
      completedSteps: strings(raw.completedSteps),
      failedStep: typeof raw.failedStep === 'string' ? raw.failedStep : null,
      plannedSteps: strings(raw.plannedSteps),
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
      finishedAt: typeof raw.finishedAt === 'number' ? raw.finishedAt : null,
    };
  }

  async function usageOf(tenantId) {
    const w = (await activeStore.getWallet(tenantId)) || { allowanceUsd: 0, usedUsd: 0, periodEnd: null };
    const tenant = await activeStore.getTenant(tenantId);
    return {
      aiUsedUsd: roundUsd(w.usedUsd),
      aiAllowanceUsd: roundUsd(w.allowanceUsd),
      periodEnd: w.periodEnd ?? null,
      sandbox: tenant ? await sandboxUsageOf(tenant) : null,
    };
  }

  function costOf(model, tokens) {
    const price = typeof prices[model] === 'number' ? prices[model] : defaultPricePer1kUsd;
    return roundUsd((Math.max(0, Number(tokens) || 0) / 1000) * price);
  }

  function signatureFor(method, pathWithQuery, timestamp, rawBody) {
    return createHmac('sha256', String(serviceToken))
      .update(`${String(method || 'GET').toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${rawBody || ''}`)
      .digest('hex');
  }

  function verifyRequest(req, rawBody, pathWithQuery) {
    const headers = req.headers || {};
    const auth = String(headers.authorization || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    if (!bearer || !safeEqual(bearer[1].trim(), serviceToken)) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    const timestamp = String(headers['x-maghz-timestamp'] || '');
    const tsNum = Number(timestamp);
    if (!timestamp || !Number.isFinite(tsNum) || Math.abs(now() - tsNum) > replayWindowMs) {
      return { ok: false, status: 401, error: 'timestamp_out_of_window' };
    }
    const signature = String(headers['x-maghz-signature'] || '');
    const expected = signatureFor(req.method || 'GET', pathWithQuery, timestamp, rawBody);
    if (!signature || !safeEqual(signature, expected)) {
      return { ok: false, status: 401, error: 'bad_signature' };
    }
    return { ok: true };
  }

  /** Mint a short-lived, single-use SSO handoff token (console side). */
  function createHandoffToken({ tenantId, email, ttlMs = 120_000, nonce = randomUUID() }) {
    const payload = b64url(JSON.stringify({
      tid: String(tenantId || ''),
      email: String(email || '').trim().toLowerCase(),
      exp: now() + Math.max(1000, Number(ttlMs) || 120_000),
      nonce: String(nonce),
    }));
    const sig = b64url(createHmac('sha256', String(signingSecret)).update(payload).digest());
    return `${payload}.${sig}`;
  }

  /** Sync result for the memory store, Promise for the PG store. */
  function verifyHandoffToken(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return { ok: false };
    const [payload, sig] = parts;
    const expected = b64url(createHmac('sha256', String(signingSecret)).update(payload).digest());
    if (!safeEqual(sig, expected)) return { ok: false };
    let data;
    try {
      data = JSON.parse(fromB64url(payload).toString('utf8'));
    } catch {
      return { ok: false };
    }
    if (!data || typeof data.email !== 'string' || !data.email || typeof data.tid !== 'string' || !data.tid) {
      return { ok: false };
    }
    if (typeof data.exp !== 'number' || data.exp <= now()) return { ok: false };
    if (!data.nonce) return { ok: false };
    const email = data.email.trim().toLowerCase();
    // Single-use: the store consumes the nonce atomically and only when the
    // tenant exists, so a token cannot be replayed or forged for a ghost tenant.
    const consumed = activeStore.consumeHandoffNonce(String(data.nonce), data.tid);
    if (isThenable(consumed)) {
      return consumed.then((ok) => (ok ? { ok: true, tenantId: data.tid, email } : { ok: false }));
    }
    return consumed ? { ok: true, tenantId: data.tid, email } : { ok: false };
  }

  async function handle(req, res) {
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(body));
    };

    let rawBody = '';
    try {
      if (String(req.method || 'GET').toUpperCase() !== 'GET') rawBody = await readRawBody(req);
    } catch (err) {
      if (err && err.code === 'TOO_LARGE') {
        send(413, { ok: false, error: 'body_too_large' });
        return;
      }
      send(400, { ok: false, error: 'bad_request' });
      return;
    }

    const url = new URL(req.url || '/', 'http://internal');
    const pathWithQuery = url.pathname + url.search;

    const auth = verifyRequest(req, rawBody, pathWithQuery);
    if (!auth.ok) {
      send(auth.status, { ok: false, error: auth.error });
      return;
    }

    let body = {};
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        send(400, { ok: false, error: 'invalid_json' });
        return;
      }
    }

    // ── GET /internal/runtime/context?host= ──────────────────────────────
    if (url.pathname === '/internal/runtime/context') {
      if (String(req.method || '').toUpperCase() !== 'GET') {
        send(405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      const tenant = await findTenantByHost(url.searchParams.get('host'));
      if (!tenant) {
        send(404, { ok: false, error: 'unknown_tenant' });
        return;
      }
      const status = String(tenant.status || 'active');
      const readOnly = tenant.readOnly === true || status === 'suspended';
      send(200, {
        tenant: {
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          status,
          readOnly,
          plan: tenant.plan || null,
        },
        dbUrl: tenant.dbUrl || '',
        features: tenant.features || {},
        limits: tenant.limits || {},
        ai: tenant.ai || {},
        usage: await usageOf(tenant.id),
        provisioning: publicProvisioningOf(tenant.provisioning),
        branding: tenant.branding || {},
        platform: tenant.platform || {},
      });
      return;
    }

    // ── POST /internal/ai/authorize ──────────────────────────────────────
    if (url.pathname === '/internal/ai/authorize') {
      const tenant = await activeStore.getTenant(String(body.tenantId || ''));
      if (!tenant) {
        send(404, { allowed: false, error: { message: 'unknown tenant' } });
        return;
      }
      const status = String(tenant.status || 'active');
      if (status === 'suspended' || status === 'archived' || status === 'provisioning' || status === 'failed') {
        send(403, { allowed: false, remainingUsd: await remainingOf(tenant.id), error: { message: 'tenant is not active' } });
        return;
      }
      const requestId = String(body.requestId || '');
      if (!requestId) {
        send(400, { allowed: false, error: { message: 'requestId is required' } });
        return;
      }
      // Idempotent by requestId: a retried authorize returns the same hold.
      const existing = await activeStore.findReservation(requestId);
      if (existing) {
        send(200, { allowed: true, remainingUsd: await remainingOf(tenant.id), reservationId: existing.reservationId });
        return;
      }
      const model = typeof body.model === 'string' ? body.model : '';
      const allowedModels = tenant.ai && Array.isArray(tenant.ai.models) ? tenant.ai.models : [];
      if (allowedModels.length > 0 && !allowedModels.includes(model)) {
        send(400, { allowed: false, error: { message: 'model not allowed on this plan' } });
        return;
      }
      const estTokens = Math.max(1, Number(body.estTokens) || 1);
      const estimate = Math.max(0.000001, costOf(model, estTokens));
      const hold = await activeStore.authorizeHold({
        requestId,
        reservationId: `res_${randomUUID()}`,
        tenantId: tenant.id,
        amountUsd: estimate,
      });
      if (hold.outcome === 'existing') {
        send(200, { allowed: true, remainingUsd: await remainingOf(tenant.id), reservationId: hold.reservationId });
        return;
      }
      if (hold.outcome === 'insufficient') {
        send(402, {
          allowed: false,
          remainingUsd: hold.remainingUsd,
          reservationId: null,
          error: { message: 'quota exceeded' },
        });
        return;
      }
      send(200, { allowed: true, remainingUsd: hold.remainingUsd, reservationId: hold.reservationId });
      return;
    }

    // ── POST /internal/ai/commit ─────────────────────────────────────────
    if (url.pathname === '/internal/ai/commit') {
      const requestId = String(body.requestId || '');
      let chargedUsd = 0;
      if (!body.failed && body.usage && typeof body.usage === 'object') {
        const prompt = Math.max(0, Number(body.usage.promptTokens) || 0);
        const completion = Math.max(0, Number(body.usage.completionTokens) || 0);
        const total = prompt + completion > 0 ? prompt + completion : Math.max(0, Number(body.usage.totalTokens) || 0);
        chargedUsd = costOf(String(body.model || body.usage.model || ''), total);
      }
      // Idempotent: committing twice returns the first result, charges once.
      const settlement = await activeStore.settleReservation({
        requestId,
        failed: Boolean(body.failed),
        chargedUsd,
      });
      if (settlement.outcome === 'unknown') {
        send(404, { ok: false, error: 'unknown_reservation' });
        return;
      }
      send(200, settlement.result);
      return;
    }

    // ── POST /internal/usage ─────────────────────────────────────────────
    if (url.pathname === '/internal/usage') {
      const events = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : null);
      if (!events) {
        send(400, { ok: false, error: 'events array is required' });
        return;
      }
      const accepted = await activeStore.recordUsage(events);
      send(202, { ok: true, accepted });
      return;
    }

    // ── POST /internal/handoff/verify ────────────────────────────────────
    if (url.pathname === '/internal/handoff/verify') {
      const verified = await verifyHandoffToken(body.token);
      if (!verified.ok) {
        send(401, { valid: false, error: 'invalid_token' });
        return;
      }
      send(200, { valid: true, tenantId: verified.tenantId, email: verified.email });
      return;
    }

    // ── POST /internal/jobs ──────────────────────────────────────────────
    // Queue a compute job (Vercel Sandbox / Workflow in a real platform).
    // The reference implementation only records the job; a worker would
    // flip its status/result. Gated by tenant status, features.sandboxJobs
    // and limits.sandboxMinutes.
    if (url.pathname === '/internal/jobs' && String(req.method || 'GET').toUpperCase() === 'POST') {
      const tenant = await activeStore.getTenant(String(body.tenantId || ''));
      if (!tenant) {
        send(404, { ok: false, error: 'unknown_tenant' });
        return;
      }
      const status = String(tenant.status || 'active');
      if (status === 'suspended' || status === 'archived' || status === 'provisioning' || status === 'failed') {
        send(403, { ok: false, error: { message: 'tenant is not active' } });
        return;
      }
      if (!(tenant.features && tenant.features.sandboxJobs === true)) {
        send(403, { ok: false, error: { message: 'sandbox jobs are not enabled on this plan' } });
        return;
      }
      const maxMinutes = Number(tenant.limits && tenant.limits.sandboxMinutes) || 0;
      if (maxMinutes <= 0) {
        send(403, { ok: false, error: { message: 'sandbox minutes are not included in this plan' } });
        return;
      }
      const requestId = String(body.requestId || '');
      if (!requestId) {
        send(400, { ok: false, error: { message: 'requestId is required' } });
        return;
      }
      // Idempotent submit: the same requestId returns the original job.
      const existing = await activeStore.findJobByRequest(requestId);
      if (existing) {
        send(202, { ok: true, jobId: existing.id, status: existing.status });
        return;
      }
      const kind = typeof body.kind === 'string' ? body.kind : '';
      if (!JOB_KIND_RE.test(kind)) {
        send(400, { ok: false, error: { message: 'invalid job kind' } });
        return;
      }
      const estMinutes = Math.max(1, Math.ceil(Number(body.estMinutes) || 1));
      if (estMinutes > maxMinutes) {
        send(402, { ok: false, error: { message: 'job estimate exceeds sandbox minutes allowance' } });
        return;
      }
      // Monthly period quota: accumulated metered compute minutes + the new
      // job's estimate must fit in `limits.sandboxMinutes` for this period.
      const usedMinutes = typeof activeStore.getComputeUsage === 'function'
        ? Number(await activeStore.getComputeUsage(tenant.id, periodOf(now()))) || 0
        : 0;
      if (usedMinutes + estMinutes > maxMinutes) {
        send(402, {
          ok: false,
          code: 'sandbox_minutes_quota',
          usedMinutes,
          estMinutes,
          maxMinutes,
          error: { message: `sandbox minutes quota exceeded (${usedMinutes} used + ${estMinutes} est > ${maxMinutes} min)` },
        });
        return;
      }
      let payloadBytes = 0;
      try { payloadBytes = Buffer.byteLength(JSON.stringify(body.payload ?? null), 'utf8'); } catch { payloadBytes = MAX_JOB_PAYLOAD_BYTES + 1; }
      if (payloadBytes > MAX_JOB_PAYLOAD_BYTES) {
        send(413, { ok: false, error: { message: 'job payload too large' } });
        return;
      }
      const job = {
        id: `job_${randomUUID()}`,
        tenantId: tenant.id,
        userId: typeof body.userId === 'string' ? body.userId : null,
        companyId: typeof body.companyId === 'string' ? body.companyId : null,
        kind,
        estMinutes,
        status: 'queued',
        createdAt: now(),
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null,
      };
      const created = await activeStore.createJob({ requestId, job, payload: body.payload ?? null });
      const stored = created.existing || created.job;
      send(202, { ok: true, jobId: stored.id, status: stored.status });
      return;
    }

    // ── GET /internal/jobs?jobId=&tenantId= ──────────────────────────────
    if (url.pathname === '/internal/jobs' && String(req.method || 'GET').toUpperCase() === 'GET') {
      const jobId = url.searchParams.get('jobId') || '';
      const tenantId = url.searchParams.get('tenantId') || '';
      const job = await activeStore.getJob(jobId, tenantId);
      if (!job) {
        send(404, { ok: false, error: 'unknown_job' });
        return;
      }
      send(200, { ok: true, job });
      return;
    }

    // ── POST /internal/provisioning ─────────────────────────────────────
    // Queue tenant provisioning on a background worker. Creates a
    // `provisioning` placeholder tenant immediately so the workspace domain
    // resolves with `provisioning` progress from the very first request.
    // Protected by the same Bearer + timestamp + HMAC signature check above.
    if (url.pathname === '/internal/provisioning' && String(req.method || '').toUpperCase() === 'POST') {
      if (!provisioningService || typeof provisioningService.enqueue !== 'function') {
        send(503, { ok: false, error: 'provisioning_disabled' });
        return;
      }
      try {
        const result = await provisioningService.enqueue(body || {});
        const { status, ...rest } = result;
        send(Number.isInteger(status) ? status : (result && result.ok ? 200 : 400), rest);
      } catch {
        // Never echo raw database URLs or internal stack traces.
        send(500, { ok: false, error: 'enqueue_failed' });
      }
      return;
    }

    // ── GET /internal/provisioning?jobId=|slug= ─────────────────────────
    if (url.pathname === '/internal/provisioning' && String(req.method || 'GET').toUpperCase() === 'GET') {
      if (!provisioningService || typeof provisioningService.getPublicStatus !== 'function') {
        send(503, { ok: false, error: 'provisioning_disabled' });
        return;
      }
      const jobId = url.searchParams.get('jobId') || '';
      const slug = url.searchParams.get('slug') || '';
      if (!jobId && !slug) {
        send(400, { ok: false, error: 'jobId_or_slug_required' });
        return;
      }
      const job = await provisioningService.getPublicStatus({ jobId, slug });
      if (!job) {
        send(404, { ok: false, error: 'unknown_provision_job' });
        return;
      }
      send(200, { ok: true, job });
      return;
    }

    if (url.pathname === '/internal/provisioning') {
      send(405, { ok: false, error: 'method_not_allowed' });
      return;
    }

    send(404, { ok: false, error: 'not_found' });
  }

  return {
    handle,
    createHandoffToken,
    verifyHandoffToken,
    // Provisioner surface (sync for the memory store, Promise for the PG store)
    registerTenant,
    updateTenant,
    getTenant,
    findTenantBySlug,
    findTenantByHost,
    setProvisioningService(service) {
      provisioningService = service || null;
    },
    // Test/diagnostics surface
    inspect: () => activeStore.inspect(),
  };
}

export { DEFAULT_REPLAY_WINDOW_MS, DEFAULT_PRICE_PER_1K_USD };
