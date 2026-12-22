/**
 * Reference control plane for managed hosting — internal contract.
 *
 * This is the minimal, dependency-free implementation of the five internal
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
 *
 * Authentication on every request:
 *   authorization: Bearer <PLATFORM_SERVICE_TOKEN>
 *   x-maghz-timestamp: <unix ms>          (rejected outside ±5 minutes)
 *   x-maghz-signature: hex(HMAC-SHA256(serviceToken,
 *       METHOD + "\n" + pathWithQuery + "\n" + timestamp + "\n" + rawBody))
 *
 * State (wallets, reservations, nonces, usage) is in-memory: swap it for a
 * real database in production. The API shapes here are what the contract
 * test (api/_lib/managed/platformContract.test.js) pins against the app's
 * platform client.
 */

import { createHmac, randomUUID, timingSafeEqual, createHash } from 'node:crypto';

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
  serviceToken,
  signingSecret,
  baseDomain = '',
  now = () => Date.now(),
  replayWindowMs = DEFAULT_REPLAY_WINDOW_MS,
  prices = {},
  defaultPricePer1kUsd = DEFAULT_PRICE_PER_1K_USD,
} = {}) {
  if (!serviceToken || String(serviceToken).length < 16) {
    throw new Error('serviceToken of at least 16 characters is required');
  }
  if (!signingSecret || String(signingSecret).length < 16) {
    throw new Error('signingSecret of at least 16 characters is required');
  }

  const base = String(baseDomain || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  const byId = new Map(tenants.map((t) => [t.id, t]));
  const bySlug = new Map(tenants.filter((t) => t.slug).map((t) => [t.slug, t]));
  const byDomain = new Map();
  for (const t of tenants) {
    for (const d of t.domains || []) byDomain.set(String(d).trim().toLowerCase(), t);
  }

  const wallets = new Map();
  for (const t of tenants) {
    const w = t.wallet || {};
    wallets.set(t.id, {
      allowanceUsd: Number(w.allowanceUsd ?? 0),
      usedUsd: Number(w.usedUsd ?? 0),
      reservedUsd: 0,
      periodEnd: w.periodEnd ?? null,
    });
  }

  /** requestId → { reservationId, tenantId, amountUsd, status, result } */
  const reservations = new Map();
  const usedNonces = new Set();
  const usageKeys = new Set();
  const usageEvents = [];
  /** jobId → job; requestId → jobId (idempotent submit) */
  const jobs = new Map();
  const jobsByRequest = new Map();
  const JOB_KIND_RE = /^[a-z][a-z0-9-]{1,39}$/;
  const MAX_JOB_PAYLOAD_BYTES = 32 * 1024;

  function findTenantByHost(host) {
    const h = normalizeHost(host);
    if (!h) return null;
    if (byDomain.has(h)) return byDomain.get(h);
    if (base && h.endsWith(`.${base}`)) {
      const slug = h.slice(0, -(base.length + 1));
      if (slug && !slug.includes('.')) return bySlug.get(slug) || null;
    }
    return null;
  }

  function findTenantBySlug(slug) {
    return bySlug.get(String(slug || '').trim().toLowerCase()) || null;
  }

  /** Register a new tenant (used by the provisioner). Idempotency is the
   * caller's job; duplicate id or slug throws. */
  function registerTenant(tenant) {
    if (!tenant || typeof tenant !== 'object' || !tenant.id) throw new Error('tenant id is required');
    if (byId.has(tenant.id)) throw new Error(`tenant already exists: ${tenant.id}`);
    const slug = tenant.slug ? String(tenant.slug).trim().toLowerCase() : '';
    if (slug && bySlug.has(slug)) throw new Error(`tenant slug already exists: ${slug}`);
    byId.set(tenant.id, tenant);
    if (slug) bySlug.set(slug, tenant);
    for (const d of tenant.domains || []) byDomain.set(String(d).trim().toLowerCase(), tenant);
    const w = tenant.wallet || {};
    wallets.set(tenant.id, {
      allowanceUsd: Number(w.allowanceUsd ?? 0),
      usedUsd: Number(w.usedUsd ?? 0),
      reservedUsd: 0,
      periodEnd: w.periodEnd ?? null,
    });
    return tenant;
  }

  /** Patch a tenant in place (status transitions, dbUrl, plan changes). */
  function updateTenant(tenantId, patch = {}) {
    const t = byId.get(String(tenantId || ''));
    if (!t) return null;
    if (patch.slug !== undefined) {
      const nextSlug = String(patch.slug || '').trim().toLowerCase();
      if (nextSlug && nextSlug !== t.slug) {
        if (bySlug.has(nextSlug)) throw new Error(`tenant slug already exists: ${nextSlug}`);
        if (t.slug) bySlug.delete(t.slug);
        t.slug = nextSlug;
        bySlug.set(nextSlug, t);
      }
    }
    if (patch.domains !== undefined) {
      for (const d of t.domains || []) byDomain.delete(String(d).trim().toLowerCase());
      t.domains = Array.isArray(patch.domains) ? patch.domains : [];
      for (const d of t.domains) byDomain.set(String(d).trim().toLowerCase(), t);
    }
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'slug' || key === 'domains' || key === 'id') continue;
      t[key] = value;
    }
    if (patch.wallet !== undefined) {
      const w = patch.wallet || {};
      const prev = wallets.get(t.id) || { reservedUsd: 0 };
      wallets.set(t.id, {
        allowanceUsd: Number(w.allowanceUsd ?? prev.allowanceUsd ?? 0),
        usedUsd: Number(w.usedUsd ?? prev.usedUsd ?? 0),
        reservedUsd: prev.reservedUsd || 0,
        periodEnd: w.periodEnd ?? prev.periodEnd ?? null,
      });
    }
    return t;
  }

  function getTenant(tenantId) {
    return byId.get(String(tenantId || '')) || null;
  }

  function remainingOf(tenantId) {
    const w = wallets.get(tenantId);
    if (!w) return 0;
    return Math.max(0, roundUsd(w.allowanceUsd - w.usedUsd - w.reservedUsd));
  }

  function usageOf(tenantId) {
    const w = wallets.get(tenantId) || { allowanceUsd: 0, usedUsd: 0, periodEnd: null };
    return {
      aiUsedUsd: roundUsd(w.usedUsd),
      aiAllowanceUsd: roundUsd(w.allowanceUsd),
      periodEnd: w.periodEnd ?? null,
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
    if (!data.nonce || usedNonces.has(data.nonce)) return { ok: false };
    if (!byId.has(data.tid)) return { ok: false };
    usedNonces.add(data.nonce);
    return { ok: true, tenantId: data.tid, email: data.email.trim().toLowerCase() };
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
      const tenant = findTenantByHost(url.searchParams.get('host'));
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
        dbUrl: tenant.dbUrl,
        features: tenant.features || {},
        limits: tenant.limits || {},
        ai: tenant.ai || {},
        usage: usageOf(tenant.id),
        branding: tenant.branding || {},
        platform: tenant.platform || {},
      });
      return;
    }

    // ── POST /internal/ai/authorize ──────────────────────────────────────
    if (url.pathname === '/internal/ai/authorize') {
      const tenant = byId.get(String(body.tenantId || ''));
      if (!tenant) {
        send(404, { allowed: false, error: { message: 'unknown tenant' } });
        return;
      }
      const status = String(tenant.status || 'active');
      if (status === 'suspended' || status === 'archived' || status === 'provisioning') {
        send(403, { allowed: false, remainingUsd: remainingOf(tenant.id), error: { message: 'tenant is not active' } });
        return;
      }
      const requestId = String(body.requestId || '');
      if (!requestId) {
        send(400, { allowed: false, error: { message: 'requestId is required' } });
        return;
      }
      // Idempotent by requestId: a retried authorize returns the same hold.
      const existing = reservations.get(requestId);
      if (existing) {
        send(200, { allowed: true, remainingUsd: remainingOf(tenant.id), reservationId: existing.reservationId });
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
      const wallet = wallets.get(tenant.id);
      const available = wallet.allowanceUsd - wallet.usedUsd - wallet.reservedUsd;
      if (estimate > available + 1e-9) {
        send(402, {
          allowed: false,
          remainingUsd: remainingOf(tenant.id),
          reservationId: null,
          error: { message: 'quota exceeded' },
        });
        return;
      }
      wallet.reservedUsd = roundUsd(wallet.reservedUsd + estimate);
      const reservationId = `res_${randomUUID()}`;
      reservations.set(requestId, {
        reservationId,
        tenantId: tenant.id,
        amountUsd: estimate,
        status: 'held',
        result: null,
      });
      send(200, { allowed: true, remainingUsd: remainingOf(tenant.id), reservationId });
      return;
    }

    // ── POST /internal/ai/commit ─────────────────────────────────────────
    if (url.pathname === '/internal/ai/commit') {
      const requestId = String(body.requestId || '');
      const reservation = reservations.get(requestId);
      if (!reservation) {
        send(404, { ok: false, error: 'unknown_reservation' });
        return;
      }
      // Idempotent: committing twice returns the first result, charges once.
      if (reservation.status !== 'held') {
        send(200, reservation.result);
        return;
      }
      const wallet = wallets.get(reservation.tenantId);
      wallet.reservedUsd = Math.max(0, roundUsd(wallet.reservedUsd - reservation.amountUsd));
      let chargedUsd = 0;
      if (!body.failed && body.usage && typeof body.usage === 'object') {
        const prompt = Math.max(0, Number(body.usage.promptTokens) || 0);
        const completion = Math.max(0, Number(body.usage.completionTokens) || 0);
        const total = prompt + completion > 0 ? prompt + completion : Math.max(0, Number(body.usage.totalTokens) || 0);
        chargedUsd = costOf(String(body.model || body.usage.model || ''), total);
        wallet.usedUsd = roundUsd(wallet.usedUsd + chargedUsd);
      }
      reservation.status = body.failed ? 'released' : 'committed';
      reservation.result = {
        ok: true,
        remainingUsd: remainingOf(reservation.tenantId),
        chargedUsd,
      };
      send(200, reservation.result);
      return;
    }

    // ── POST /internal/usage ─────────────────────────────────────────────
    if (url.pathname === '/internal/usage') {
      const events = Array.isArray(body) ? body : (Array.isArray(body.events) ? body.events : null);
      if (!events) {
        send(400, { ok: false, error: 'events array is required' });
        return;
      }
      let accepted = 0;
      for (const event of events) {
        const key = event && event.idempotencyKey ? String(event.idempotencyKey) : null;
        if (key) {
          if (usageKeys.has(key)) continue;
          usageKeys.add(key);
        }
        usageEvents.push(event);
        accepted += 1;
      }
      send(202, { ok: true, accepted });
      return;
    }

    // ── POST /internal/handoff/verify ────────────────────────────────────
    if (url.pathname === '/internal/handoff/verify') {
      const verified = verifyHandoffToken(body.token);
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
      const tenant = byId.get(String(body.tenantId || ''));
      if (!tenant) {
        send(404, { ok: false, error: 'unknown_tenant' });
        return;
      }
      const status = String(tenant.status || 'active');
      if (status === 'suspended' || status === 'archived' || status === 'provisioning') {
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
      const existingId = jobsByRequest.get(requestId);
      if (existingId) {
        const existing = jobs.get(existingId);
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
      jobs.set(job.id, job);
      jobsByRequest.set(requestId, job.id);
      send(202, { ok: true, jobId: job.id, status: job.status });
      return;
    }

    // ── GET /internal/jobs?jobId=&tenantId= ──────────────────────────────
    if (url.pathname === '/internal/jobs' && String(req.method || 'GET').toUpperCase() === 'GET') {
      const jobId = url.searchParams.get('jobId') || '';
      const tenantId = url.searchParams.get('tenantId') || '';
      const job = jobs.get(jobId);
      if (!job || (tenantId && job.tenantId !== tenantId)) {
        send(404, { ok: false, error: 'unknown_job' });
        return;
      }
      send(200, { ok: true, job });
      return;
    }

    send(404, { ok: false, error: 'not_found' });
  }

  return {
    handle,
    createHandoffToken,
    verifyHandoffToken,
    // Provisioner surface
    registerTenant,
    updateTenant,
    getTenant,
    findTenantBySlug,
    findTenantByHost,
    // Test/diagnostics surface
    inspect: () => ({
      wallets: Object.fromEntries([...wallets].map(([id, w]) => [id, { ...w }])),
      reservations: Object.fromEntries([...reservations].map(([id, r]) => [id, { ...r }])),
      usageEvents: usageEvents.length,
      jobs: Object.fromEntries([...jobs].map(([id, j]) => [id, { ...j }])),
      tenants: Object.fromEntries([...byId].map(([id, t]) => [id, { ...t }])),
    }),
  };
}

export { DEFAULT_REPLAY_WINDOW_MS, DEFAULT_PRICE_PER_1K_USD };
